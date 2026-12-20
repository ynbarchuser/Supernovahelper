import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';
import Shell from 'gi://Shell';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import GdkPixbuf from 'gi://GdkPixbuf';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import {Hands, RUNTIME} from './hands.js';
import {parseCommand} from './commands.js';

const WIDTH = 440;
const CONFIG = `${GLib.get_user_config_dir()}/supernova`;
const TIMERS = `${CONFIG}/timers.json`;
const IFACE = '<node><interface name="io.github.supernova"><method name="Toggle"/><method name="Ask"><arg type="s" direction="in"/></method></interface></node>';
// Only Toggle is real: Ask just pre-fills the box, so other programs cannot make Supernova act.

function vbox(params = {}) {
    const box = new St.BoxLayout(params);
    if ('orientation' in box)
        box.orientation = Clutter.Orientation.VERTICAL;
    else
        box.vertical = true;
    return box;
}

function label(text, style, wrap = true) {
    const l = new St.Label({text, style_class: style, x_expand: true});
    if (wrap) {
        l.clutter_text.line_wrap = true;
        l.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        l.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
    }
    return l;
}

function button(child, style, onClick, name) {
    const b = new St.Button({style_class: style, can_focus: true, track_hover: true,
        y_align: Clutter.ActorAlign.CENTER, accessible_name: name ?? ''});
    if (typeof child === 'string')
        b.label = child;
    else
        b.child = child;
    b.connect('clicked', onClick);
    return b;
}

const icon = (name, size = 16) => new St.Icon({icon_name: name, icon_size: size});
const clock = s => {
    const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), sec = s % 60;
    return (h ? `${h}:${String(m).padStart(2, '0')}` : `${m}`) + `:${String(sec).padStart(2, '0')}`;
};

export default class Supernova extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._hands = new Hands();
        this._sources = new Set();
        this._timers = [];
        this._logo = Gio.icon_new_for_string(`${this.path}/icons/supernova.svg`);
        this._glassCount = 0;
        this._open = false;
        this._busy = false;
        this._live = this._settings.get_boolean('live');
        this._cornerBlocked = false;
        GLib.mkdir_with_parents(CONFIG, 0o700);

        this._buildPanelButton();
        this._buildPopup();
        this._buildHud();
        this._buildCorner();

        this._bind('stop-key', () => this.stopAll());
        this._bindToggle();
        this._signals = [
            [global.display, global.display.connect('in-fullscreen-changed', () => this._bindToggle())],
            [global.display, global.display.connect('notify::focus-window', () => this._bindToggle())],
            [Main.layoutManager, Main.layoutManager.connect('monitors-changed', () => this._place())],
            [this._settings, this._settings.connect('changed::hot-corner', () => this._place())],
        ];

        this._dbus = Gio.DBusExportedObject.wrapJSObject(IFACE, {
            Toggle: () => this.toggle(),
            Ask: text => {
                this.open().then(() => this._entry?.set_text(text.slice(0, 500)));
            },
        });
        this._dbus.export(Gio.DBus.session, '/io/github/supernova');
        this._loadTimers();
        this._place();
    }

    disable() {
        this._stopBot();
        this._killBrain();
        this._closeNow();
        for (const [obj, id] of this._signals)
            obj.disconnect(id);
        for (const id of this._sources)
            GLib.source_remove(id);
        this._sources.clear();
        Main.wm.removeKeybinding('stop-key');
        if (this._toggleBound)
            Main.wm.removeKeybinding('toggle-key');
        this._toggleBound = false;
        this._dbus.unexport();
        this._cards.get_parent()?.remove_child(this._cards);
        this._cards.destroy();
        for (const a of [this._root, this._hud, this._corner]) {
            Main.layoutManager.removeChrome(a);
            a.destroy();
        }
        this._button.destroy();
        this._hands.destroy();
        this._dbus = this._root = this._hud = this._corner = this._cards = this._button = null;
        this._hands = this._settings = this._entry = this._panel = this._chat = null;
        this._timers = [];
    }

    // ---------- small helpers ----------
    _later(ms, fn, repeat = false) {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            const again = fn() !== false && repeat;
            if (!again)
                this._sources.delete(id);
            return again;
        });
        this._sources.add(id);
        return id;
    }

    _cancel(id) {
        if (id && this._sources.delete(id))
            GLib.source_remove(id);
    }

    _bind(name, fn) {
        Main.wm.addKeybinding(name, this._settings, Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
            Shell.ActionMode.ALL, fn);
    }

    _bindToggle() {
        // F3 is Minecraft's debug key: let fullscreen games have it.
        const free = !global.display.focus_window?.is_fullscreen();
        if (free && !this._toggleBound)
            this._bind('toggle-key', () => this.toggle());
        else if (!free && this._toggleBound)
            Main.wm.removeKeybinding('toggle-key');
        this._toggleBound = free;
    }

    // ---------- UI ----------
    _buildPanelButton() {
        this._button = new PanelMenu.Button(0.5, 'Supernova', true);
        const box = new St.BoxLayout({style_class: 'panel-status-menu-box'});
        this._barIcon = new St.Icon({gicon: Gio.icon_new_for_string(`${this.path}/icons/supernova-symbolic.svg`),
            style_class: 'system-status-icon'});
        box.add_child(this._barIcon);
        this._panelTime = new St.Label({style_class: 'sn-panel-time', y_align: Clutter.ActorAlign.CENTER, visible: false});
        box.add_child(this._panelTime);
        // A child button gets the click the same way on every GNOME version.
        const hit = button(box, 'sn-panel-button', () => this.toggle(), 'Supernova');
        hit.y_expand = true;
        this._button.add_child(hit);
        Main.panel.addToStatusArea('supernova', this._button, 0, 'right');
    }

    _buildPopup() {
        this._root = new St.Widget({reactive: true, visible: false});
        this._root.connect('button-press-event', (_a, event) => {
            const [x, y] = event.get_coords();
            const [px, py] = this._panel.get_transformed_position();
            if (x < px || y < py || x > px + this._panel.width || y > py + this._panel.height)
                this.close();
            return Clutter.EVENT_PROPAGATE;
        });
        this._root.connect('key-press-event', (_a, event) => {
            if (event.get_key_symbol() === Clutter.KEY_Escape) {
                this.close();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this._panel = vbox({style_class: 'sn-panel', reactive: true, width: WIDTH});
        this._panel.set_pivot_point(1, 0);
        this._root.add_child(this._panel);

        const head = new St.BoxLayout({style_class: 'sn-head'});
        this._orb = new St.Icon({gicon: this._logo, icon_size: 40});
        this._orb.set_pivot_point(0.5, 0.5);
        head.add_child(this._orb);
        const titles = vbox({style_class: 'sn-titles', x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        titles.add_child(label('Supernova', 'sn-title', false));
        this._status = label('Ready', 'sn-status', false);
        titles.add_child(this._status);
        head.add_child(titles);
        this._liveButton = button(icon('view-reveal-symbolic'), 'sn-round', () => {
            this._live = !this._live;
            this._settings.set_boolean('live', this._live);
            this._syncLive();
        }, 'Live screen view');
        head.add_child(this._liveButton);
        head.add_child(button(icon('list-add-symbolic'), 'sn-round', () => this._newChat(), 'New chat'));
        head.add_child(button(icon('emblem-system-symbolic'), 'sn-round', () => {
            this.close();
            this.openPreferences();
        }, 'Settings'));
        this._panel.add_child(head);

        this._slot = vbox({});
        this._panel.add_child(this._slot);

        this._scroll = new St.ScrollView({style_class: 'sn-scroll', x_expand: true, y_expand: true,
            hscrollbar_policy: St.PolicyType.NEVER});
        this._chat = vbox({style_class: 'sn-chat', x_expand: true});
        if (this._scroll.set_child)
            this._scroll.set_child(this._chat);
        else
            this._scroll.add_actor(this._chat);
        this._panel.add_child(this._scroll);

        const bar = new St.BoxLayout({style_class: 'sn-bar'});
        this._entry = new St.Entry({style_class: 'sn-entry', hint_text: 'Ask Supernova anything…',
            can_focus: true, x_expand: true});
        this._entry.clutter_text.connect('activate', () => this._submit());
        bar.add_child(this._entry);
        this._send = button(icon('go-up-symbolic'), 'sn-send', () => this._busy ? this.stopAll() : this._submit(), 'Send');
        bar.add_child(this._send);
        this._panel.add_child(bar);

        Main.layoutManager.addTopChrome(this._root);
        this._welcome();
        this._syncLive();
    }

    _buildHud() {
        this._hud = vbox({style_class: 'sn-hud', reactive: true, width: 340, visible: false});
        this._cards = vbox({style_class: 'sn-cards'});
        this._hud.add_child(this._cards);
        this._cards.connect('child-added', () => this._syncHud());
        this._cards.connect('child-removed', () => this._syncHud());
        Main.layoutManager.addTopChrome(this._hud);
    }

    _buildCorner() {
        this._corner = new St.Widget({reactive: true, track_hover: true, width: 4, height: 4});
        this._corner.connect('notify::hover', () => {
            this._cancel(this._dwell);
            if (this._corner.hover && !this._cornerBlocked)
                this._dwell = this._later(180, () => void this.open());
        });
        Main.layoutManager.addTopChrome(this._corner, {trackFullscreen: true});
    }

    _place() {
        const m = Main.layoutManager.primaryMonitor;
        if (!m || !this._root)
            return;
        const top = Main.panel.height + 8;
        const height = Math.min(540, m.height - top - 16);
        this._root.set_position(m.x, m.y);
        this._root.set_size(m.width, m.height);
        this._panel.set_position(m.width - WIDTH - 10, top);
        this._panel.height = height;
        this._hud.set_position(m.x + m.width - 350, m.y + top);
        this._corner.set_position(m.x + m.width - 4, m.y);
        this._corner.reactive = this._settings.get_boolean('hot-corner');
    }

    // Frosted glass: blur and tint what is behind the panel, with rounded corners baked in.
    async _paintGlass() {
        const [x, y] = [this._root.x + this._panel.x, this._root.y + this._panel.y];
        const w = this._panel.width, h = this._panel.height;
        let pix = await this._hands.grab(x, y, w, h);
        const to = d => {
            pix = pix.scale_simple(Math.max(2, Math.round(w / d)), Math.max(2, Math.round(h / d)),
                GdkPixbuf.InterpType.BILINEAR);
        };
        [6, 14, 24, 14, 8, 4, 2].forEach(to);
        const pw = pix.get_width(), ph = pix.get_height(), n = pix.get_n_channels(), row = pix.get_rowstride();
        const src = pix.get_pixels(), dst = new Uint8Array(pw * ph * 4), r = 14;
        for (let j = 0; j < ph; j++) {
            const t = j / ph;
            const tint = [44 + 38 * t, 32 + 2 * t, 92 - 24 * t];
            for (let i = 0; i < pw; i++) {
                const s = j * row + i * n, d = (j * pw + i) * 4;
                const grey = 0.3 * src[s] + 0.59 * src[s + 1] + 0.11 * src[s + 2];
                const shine = 26 * Math.max(0, 1 - (i / pw + t * 2.2));
                for (let c = 0; c < 3; c++) {
                    const sat = grey + (src[s + c] - grey) * 1.6;
                    dst[d + c] = Math.max(0, Math.min(255, sat * 0.3 + tint[c] * 0.7 + shine));
                }
                const cx = Math.max(r - i - 0.5, i + 0.5 - (pw - r), 0);
                const cy = Math.max(r - j - 0.5, j + 0.5 - (ph - r), 0);
                dst[d + 3] = 250 * Math.max(0, Math.min(1, r + 0.5 - Math.hypot(cx, cy)));
            }
        }
        const out = GdkPixbuf.Pixbuf.new_from_bytes(GLib.Bytes.new(dst), GdkPixbuf.Colorspace.RGB,
            true, 8, pw, ph, pw * 4);
        const old = `${RUNTIME}/glass-${this._glassCount}.png`;
        const path = `${RUNTIME}/glass-${++this._glassCount}.png`;
        out.savev(path, 'png', [], []);
        this._panel.style = `background-color: transparent; background-image: url("file://${path}"); background-size: contain; box-shadow: none;`;
        GLib.unlink(old);
    }

    async open(focus = true) {
        if (this._open || this._opening || !this._root)
            return;
        this._opening = true;
        this._place();
        try {
            await this._paintGlass();
        } catch (e) {
            console.warn(`Supernova glass: ${e.message}`);
        }
        this._opening = false;
        if (!this._root)
            return;
        this._open = true;
        this._cards.get_parent()?.remove_child(this._cards);
        this._slot.add_child(this._cards);
        this._root.show();
        this._syncHud();
        this._grab = Main.pushModal(this._root, {actionMode: Shell.ActionMode.NORMAL});
        if (focus)
            this._entry.grab_key_focus();
        this._panel.remove_all_transitions();
        this._panel.opacity = 0;
        this._panel.set_scale(0.55, 0.4);
        this._panel.translation_y = -18;
        this._panel.ease({opacity: 255, duration: 180, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        this._panel.ease({scale_x: 1, scale_y: 1, translation_y: 0, duration: 420,
            mode: Clutter.AnimationMode.EASE_OUT_BACK});
        this._scrollDown();
    }

    // After closing with the mouse still in the corner, wait for it to leave before reopening.
    _blockCorner() {
        const near = () => {
            const [x, y] = global.get_pointer();
            return x >= this._corner.x - 24 && x < this._corner.x + 4 && y >= this._corner.y && y <= this._corner.y + 28;
        };
        if (this._cornerBlocked || !near())
            return;
        this._cornerBlocked = true;
        this._later(250, () => {
            this._cornerBlocked = near();
            return this._cornerBlocked;
        }, true);
    }

    close() {
        if (!this._open)
            return;
        this._blockCorner();
        this._open = false;
        if (this._grab) {
            Main.popModal(this._grab);
            this._grab = null;
        }
        this._panel.ease({opacity: 0, scale_x: 0.8, scale_y: 0.7, translation_y: -12, duration: 190,
            mode: Clutter.AnimationMode.EASE_IN_CUBIC, onStopped: () => {
                if (!this._open && this._root)
                    this._closeNow();
            }});
    }

    _closeNow() {
        this._open = false;
        if (this._grab) {
            Main.popModal(this._grab);
            this._grab = null;
        }
        this._root.hide();
        if (this._cards.get_parent() !== this._hud) {
            this._cards.get_parent()?.remove_child(this._cards);
            this._hud.add_child(this._cards);
        }
        this._syncHud();
    }

    toggle() {
        if (this._open)
            this.close();
        else
            this.open();
    }

    _syncHud() {
        if (!this._hud)
            return;
        const inHud = !this._open && this._cards.get_parent() === this._hud;
        let show = false;
        // Only questions and answers float on screen; timers and bots live in the top bar.
        for (const c of this._cards.get_children()) {
            c.visible = this._open || Boolean(c.urgent);
            show = show || (inHud && Boolean(c.urgent));
        }
        if (show && !this._hud.visible) {
            this._hud.opacity = 0;
            this._hud.translation_x = 40;
            this._hud.ease({opacity: 255, translation_x: 0, duration: 320, mode: Clutter.AnimationMode.EASE_OUT_CUBIC});
        }
        this._hud.visible = show;
    }

    _syncLive() {
        if (this._live)
            this._liveButton.add_style_class_name('sn-on');
        else
            this._liveButton.remove_style_class_name('sn-on');
        this._status.text = this._live ? 'Live view on: I see your screen' : 'Ready';
    }

    _welcome() {
        const box = vbox({style_class: 'sn-welcome', x_expand: true});
        box.add_child(new St.Icon({gicon: this._logo, icon_size: 96, x_align: Clutter.ActorAlign.CENTER}));
        box.add_child(label('What can I do for you?', 'sn-hello'));
        for (const [text, send] of [['What is on my screen?', true], ['Shut down in 10 minutes', false],
            ['Start AFK bot for 30 minutes', false], ['Why is my PC slow?', true]]) {
            box.add_child(button(text, 'sn-chip', () => {
                this._entry.set_text(text);
                if (send)
                    this._submit();
                else
                    this._entry.grab_key_focus();
            }));
        }
        this._chat.add_child(box);
        this._hasWelcome = true;
    }

    _message(text, kind) {
        if (this._hasWelcome) {
            this._chat.destroy_all_children();
            this._hasWelcome = false;
        }
        const row = new St.BoxLayout({x_expand: true});
        const bubble = new St.Bin({style_class: `sn-msg sn-${kind}`, x_expand: true,
            x_align: kind === 'me' ? Clutter.ActorAlign.END : Clutter.ActorAlign.START});
        const l = label(text, 'sn-text');
        l.x_expand = false;
        l.clutter_text.selectable = true;
        l.clutter_text.reactive = true;
        bubble.child = l;
        row.add_child(bubble);
        this._chat.add_child(row);
        while (this._chat.get_n_children() > 60)
            this._chat.get_first_child().destroy();
        row.opacity = 0;
        row.translation_y = 14;
        row.ease({opacity: 255, translation_y: 0, duration: 300, mode: Clutter.AnimationMode.EASE_OUT_CUBIC});
        this._scrollDown();
    }

    _scrollDown() {
        this._later(60, () => {
            const adj = this._scroll.vadjustment ?? this._scroll.get_vscroll_bar().get_adjustment();
            adj.value = adj.upper - adj.page_size;
        });
    }

    _card(title, detail, buttons, urgent = false) {
        const card = vbox({style_class: 'sn-card', reactive: true});
        card.urgent = urgent;
        const head = new St.BoxLayout({style_class: 'sn-card-head'});
        head.add_child(new St.Icon({gicon: this._logo, icon_size: 28}));
        const texts = vbox({x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        card.titleLabel = label(title, 'sn-card-title');
        card.detailLabel = label(detail, 'sn-card-detail');
        texts.add_child(card.titleLabel);
        texts.add_child(card.detailLabel);
        head.add_child(texts);
        card.add_child(head);
        if (buttons.length) {
            const row = new St.BoxLayout({style_class: 'sn-card-buttons', x_align: Clutter.ActorAlign.END});
            for (const [name, style, fn] of buttons)
                row.add_child(button(name, `sn-pill ${style}`, fn));
            card.add_child(row);
        }
        this._cards.add_child(card);
        return card;
    }

    _setBusy(busy) {
        this._busy = busy;
        this._send.child.icon_name = busy ? 'media-playback-stop-symbolic' : 'go-up-symbolic';
        this._orb.remove_all_transitions();
        this._orb.set_scale(1, 1);
        if (busy) {
            this._orb.ease({scale_x: 1.16, scale_y: 1.16, duration: 700, repeatCount: -1, autoReverse: true,
                mode: Clutter.AnimationMode.EASE_IN_OUT_SINE});
            this._panel.add_style_class_name('sn-thinking');
            this._barIcon?.remove_all_transitions();
            this._barIcon?.ease({opacity: 110, duration: 800, repeatCount: -1, autoReverse: true,
                mode: Clutter.AnimationMode.EASE_IN_OUT_SINE});
        } else {
            this._barIcon?.remove_all_transitions();
            if (this._barIcon)
                this._barIcon.opacity = 255;
            this._barStatus = '';
            this._panel.remove_style_class_name('sn-thinking');
            this._syncLive();
        }
        this._updateBar();
    }

    // One short line in the top bar: what Supernova is doing, a bot, or the next timer.
    _updateBar() {
        if (!this._panelTime)
            return;
        let text = '';
        if (this._busy)
            text = this._barStatus || 'Thinking…';
        else if (this._bot)
            text = `${this._bot.label} ${clock(this._bot.left)}`;
        else if (this._timerText)
            text = this._timerText;
        this._panelTime.text = text;
        this._panelTime.visible = Boolean(text);
    }

    _progress(text) {
        this._status.text = text.slice(0, 48);
        this._barStatus = text.length > 26 ? `${text.slice(0, 25)}…` : text;
        this._updateBar();
    }

    // ---------- talking ----------
    _submit() {
        const text = this._entry.get_text().trim();
        const c = parseCommand(text);
        if (!text || (this._busy && !c))
            return;
        this._entry.set_text('');
        this._message(text, 'me');
        try {
            if (c && this._instant(c))
                return;
        } catch (e) {
            this._message(e.message, 'err');
            return;
        }
        if (!this._busy)
            this._ask(text);
    }

    _instant(c) {
        if (c.cmd === 'stop') {
            this.stopAll();
            this._message('Stopped everything.', 'ai');
        } else if (c.cmd === 'cancel_timer') {
            this._message(this._cancelTimers(), 'ai');
        } else if (c.cmd === 'timer') {
            this._message(this._addTimer(c), 'ai');
        } else if (c.cmd === 'bot') {
            this._message(`Switch to your game. The ${c.kind} bot starts in 4 seconds. Super+Shift+Esc stops it.`, 'ai');
            this._later(900, () => {
                this.close();
                this._startBot(c.kind, c.minutes);
            });
        } else if (c.cmd === 'open_app') {
            const app = this._findApp(c.name, true);
            if (!app)
                return false;
            app.activate();
            this._message(`Opened ${app.get_name()}.`, 'ai');
            this.close();
        }
        return true;
    }

    _config() {
        const s = this._settings;
        return {model_dir: s.get_string('model-dir'), model: s.get_string('model'),
            autopilot: s.get_boolean('autopilot'), idle_minutes: s.get_int('idle-minutes'),
            context: s.get_int('context-size'), max_steps: s.get_int('max-steps'),
            extra_args: s.get_string('extra-args')};
    }

    _brainSend(obj) {
        try {
            this._brain?.get_stdin_pipe().write_all(new TextEncoder().encode(`${JSON.stringify(obj)}\n`), null);
        } catch (e) {
            console.warn(`Supernova: ${e.message}`);
        }
    }

    _startBrain() {
        if (this._brain)
            return;
        const brain = Gio.Subprocess.new([`${this.path}/supernova-brain`],
            Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE);
        const out = new Gio.DataInputStream({base_stream: brain.get_stdout_pipe()});
        const read = () => {
            out.read_line_async(GLib.PRIORITY_DEFAULT, null, (stream, res) => {
                let line = null;
                try {
                    [line] = stream.read_line_finish_utf8(res);
                } catch (e) {
                    console.warn(`Supernova: ${e.message}`);
                }
                if (this._brain !== brain)
                    return;
                if (line === null) {
                    this._brain = null;
                    if (this._busy) {
                        this._setBusy(false);
                        this._message('My brain process crashed. Check: journalctl --user -b | grep -i supernova', 'err');
                    }
                    return;
                }
                try {
                    this._onBrain(JSON.parse(line));
                } catch (e) {
                    console.warn(`Supernova: ${e.message}`);
                }
                read();
            });
        };
        this._brain = brain;
        read();
    }

    _killBrain() {
        const brain = this._brain;
        this._brain = null;
        brain?.send_signal(15);
    }

    _ask(text) {
        try {
            this._startBrain();
        } catch (e) {
            this._message(`Could not start: ${e.message}`, 'err');
            return;
        }
        this._task = (this._task ?? 0) + 1;
        this._acted = false;
        this._setBusy(true);
        this._progress('Thinking…');
        // Work in the background: tuck the panel away, progress shows in the top bar.
        this._later(450, () => {
            if (this._busy && this._open)
                this.close();
        });
        this._brainSend({t: 'ask', task: this._task, text, live: this._live, cfg: this._config()});
    }

    _newChat() {
        this.stopAll();
        GLib.unlink(`${CONFIG}/history.json`);
        this._chat.destroy_all_children();
        this._welcome();
    }

    _onBrain(m) {
        if (m.t === 'bye') {
            this._brain = null;
            return;
        }
        if (!this._busy || m.task !== this._task)
            return;
        if (m.t === 'status') {
            this._progress(m.text);
        } else if (m.t === 'step') {
            this._message(m.text, 'step');
            this._progress(m.text);
        } else if (m.t === 'say' || m.t === 'error') {
            this._message(m.text, m.t === 'say' ? 'ai' : 'err');
            if (!this._open) {
                this._reply?.destroy();
                const card = this._card('Supernova', m.text.slice(0, 220), [
                    ['Dismiss', '', () => card.destroy()],
                    ['Open', 'sn-blue', () => {
                        card.destroy();
                        this.open();
                    }]], true);
                this._reply = card;
                card.connect('destroy', () => {
                    if (this._reply === card)
                        this._reply = null;
                });
                this._later(20000, () => {
                    if (this._reply === card)
                        card.destroy();
                });
            }
        } else if (m.t === 'done') {
            this._setBusy(false);
        } else if (m.t === 'confirm') {
            const answer = yes => {
                card.destroy();
                this._confirm = null;
                this._brainSend({t: 'confirm', id: m.id, yes});
            };
            const card = this._card(m.title, m.detail, [
                ['Deny', '', () => answer(false)], ['Allow', 'sn-blue', () => answer(true)]], true);
            this._confirm = card;
        } else if (m.t === 'call') {
            const task = this._task;
            this._doCall(m.method, m.args ?? {}, task).then(
                data => this._brainSend({t: 'result', id: m.id, ok: true, data}),
                e => this._brainSend({t: 'result', id: m.id, ok: false, data: e.message}));
        }
    }

    // Things the brain asks the desktop to do.
    async _doCall(method, a, task) {
        const hands = this._hands;
        const alive = () => {
            if (!this._hands || !this._busy || task !== this._task)
                throw new Error('stopped');
        };
        alive();
        if (method === 'screenshot') {
            const hidden = [this._root, this._hud];
            hidden.forEach(w => (w.opacity = 0));
            try {
                await hands.sleep(120);
                return await hands.screenshot();
            } finally {
                if (this._root)
                    hidden.forEach(w => (w.opacity = 255));
            }
        }
        if (['click', 'move', 'type', 'key', 'scroll', 'hold', 'look'].includes(method)) {
            if (this._open) {
                this.close();
                await hands.sleep(450);
            }
            alive();
            this._hud.hide();
            try {
                if (method === 'move') {
                    await hands.move(a.x, a.y);
                } else if (method === 'click') {
                    await hands.move(a.x, a.y);
                    alive();
                    await hands.click(a.button, a.double);
                } else if (method === 'type') {
                    await hands.type(a.text);
                } else if (method === 'key') {
                    await hands.combo(a.combo);
                } else if (method === 'scroll') {
                    await hands.scroll(Number(a.amount) || 0);
                } else if (method === 'look') {
                    await hands.look(Number(a.dx) || 0, Number(a.dy) || 0);
                } else {
                    (a.keys ?? []).forEach(k => hands.keyDown(hands.keyval(k)));
                    if (a.mouse && a.mouse !== 'null')
                        hands.buttonDown(a.mouse);
                    await hands.sleep(Math.min(20, Number(a.seconds) || 1) * 1000);
                    hands.releaseAll();
                }
                await hands.sleep(250);
            } finally {
                if (this._hud)
                    this._syncHud();
            }
            return 'done';
        }
        if (method === 'open_app') {
            const app = this._findApp(a.name, false);
            if (!app)
                throw new Error(`no app called ${a.name}`);
            this.close();
            app.activate();
            await hands.sleep(1500);
            return `opened ${app.get_name()}`;
        }
        if (method === 'list_windows')
            return global.get_window_actors().map(w => w.meta_window.get_title()).filter(Boolean).join('\n') || 'none';
        if (method === 'focus_window') {
            const win = global.get_window_actors().map(w => w.meta_window)
                .find(w => w.get_title()?.toLowerCase().includes(String(a.title).toLowerCase()));
            if (!win)
                throw new Error('window not found');
            this.close();
            Main.activateWindow(win);
            await hands.sleep(500);
            return `focused ${win.get_title()}`;
        }
        if (method === 'timer')
            return this._addTimer(a);
        if (method === 'cancel_timer')
            return this._cancelTimers();
        if (method === 'bot') {
            this.close();
            this._startBot(a.kind, a.minutes);
            return 'bot started; it keeps running by itself';
        }
        if (method === 'notify') {
            Main.notify(String(a.title), String(a.body));
            return 'shown';
        }
        throw new Error(`unknown action ${method}`);
    }

    _findApp(name, strict) {
        const q = String(name).toLowerCase().trim();
        const apps = Shell.AppSystem.get_default().get_installed().filter(i => i.should_show());
        const found = apps.find(i => i.get_name().toLowerCase() === q)
            ?? apps.find(i => i.get_name().toLowerCase().startsWith(q))
            ?? (strict ? null : apps.find(i => i.get_name().toLowerCase().includes(q) || i.get_id().toLowerCase().includes(q)));
        return found ? Shell.AppSystem.get_default().lookup_app(found.get_id()) : null;
    }

    stopAll() {
        this._stopBot();
        this._hands.releaseAll();
        if (this._busy) {
            this._task++;
            this._brainSend({t: 'stop'});
            this._confirm?.destroy();
            this._confirm = null;
            this._message('Stopped.', 'ai');
            this._setBusy(false);
        }
    }

    // ---------- Minecraft macros (no model involved, so they are instant) ----------
    _startBot(kind, minutes) {
        this._stopBot();
        const names = {afk: 'AFK bot', mine: 'Mining bot', attack: 'Attack bot', walk: 'Walk bot',
            use: 'Use / build bot', stripmine: 'Strip-mine bot'};
        if (!names[kind])
            throw new Error('unknown bot');
        const length = Math.round(60 * Math.max(0.1, Math.min(600, Number(minutes) || 10)));
        const bot = {kind, label: names[kind].replace(' bot', ''), left: length, tick: 0, wait: 3, window: null, down: false};
        bot.card = this._card(names[kind], 'Click into your game now…', [['Stop', 'sn-red', () => this._stopBot()]]);
        this._bot = bot;
        this._updateBar();
        const hands = this._hands;
        const key = n => hands.keyval(n);
        const tap = async (name, ms) => {
            hands.keyDown(key(name));
            await hands.sleep(ms);
            if (this._bot === bot)
                hands.keyUp(key(name));
        };
        bot.source = this._later(500, () => {
            if (this._bot !== bot)
                return false;
            bot.tick++;
            const second = bot.tick % 2 === 0;
            if (bot.wait > 0) {
                if (second && --bot.wait === 0)
                    bot.window = global.display.focus_window;
                return true;
            }
            if (this._open || global.display.focus_window !== bot.window || !bot.window) {
                if (bot.down)
                    hands.releaseAll();
                bot.down = false;
                bot.card.detailLabel.text = 'Paused: go back to the game window';
                return true;
            }
            if (second && --bot.left <= 0) {
                this._stopBot();
                Main.notify('Supernova', `${names[kind]} finished.`);
                return false;
            }
            bot.card.detailLabel.text = `Running, ${clock(bot.left)} left. Super+Shift+Esc stops.`;
            this._updateBar();
            if (!bot.down) {
                if (kind === 'mine' || kind === 'stripmine')
                    hands.buttonDown('left');
                if (kind === 'use')
                    hands.buttonDown('right');
                if (kind === 'walk' || kind === 'stripmine')
                    hands.keyDown(key('w'));
                bot.down = true;
            }
            if (kind === 'attack' && second)
                hands.click('left', false);
            if (kind === 'walk' && bot.tick % 8 === 0)
                tap('space', 120);
            if (kind === 'afk' && bot.tick % 50 === 0) {
                tap('space', 150);
                const d = bot.tick % 100 === 0 ? 60 : -60;
                hands.look(d, 0);
            }
            return true;
        }, true);
    }

    _stopBot() {
        const bot = this._bot;
        if (!bot)
            return;
        this._bot = null;
        this._cancel(bot.source);
        this._hands.releaseAll();
        bot.card.destroy();
        this._updateBar();
    }

    // ---------- timers (systemd runs them, so they survive lock screen and cost nothing) ----------
    _addTimer(a) {
        const seconds = Math.round(Number(a.seconds));
        if (!(seconds > 0 && seconds <= 7 * 86400))
            throw new Error('time must be between 1 second and 7 days');
        const action = a.action ?? 'notify';
        const label_ = String(a.label || {shutdown: 'Shut down', reboot: 'Restart', suspend: 'Sleep',
            logout: 'Log out', notify: 'Timer', command: 'Command'}[action] || 'Timer').slice(0, 80);
        const commands = {
            shutdown: ['systemctl', 'poweroff'], reboot: ['systemctl', 'reboot'], suspend: ['systemctl', 'suspend'],
            logout: ['gnome-session-quit', '--logout', '--no-prompt'],
            notify: ['sh', '-c', 'notify-send -u critical -i supernova Supernova "$1"; canberra-gtk-play -i alarm-clock-elapsed || true', 'sh', label_],
            command: ['bash', '-c', String(a.command ?? 'true')],
        };
        if (!commands[action])
            throw new Error('unknown timer action');
        const unit = `supernova-${Date.now().toString(36)}`;
        const proc = Gio.Subprocess.new(['systemd-run', '--user', '--collect', `--unit=${unit}`,
            `--on-active=${seconds}s`, '--timer-property=AccuracySec=1s', ...commands[action]],
        Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_PIPE);
        const timer = {unit, label: label_, end: Math.floor(Date.now() / 1000) + seconds};
        proc.communicate_utf8_async(null, null, (p, res) => {
            const [, , err] = p.communicate_utf8_finish(res);
            if (!p.get_successful() && this._hands) {
                this._dropTimer(timer);
                this._message(`Timer could not be set: ${err}`, 'err');
            }
        });
        this._timers.push(timer);
        this._showTimer(timer);
        this._saveTimers();
        return `${label_} in ${clock(seconds)}. Say “cancel timer” to stop it.`;
    }

    _showTimer(timer) {
        timer.card = this._card(timer.label, '', [['Cancel', 'sn-red', () => this._cancelTimer(timer)]]);
        timer.card.detailLabel.add_style_class_name('sn-count');
        this._tickTimers();
        if (!this._ticker)
            this._ticker = this._later(1000, () => this._tickTimers(), true);
    }

    _tickTimers() {
        const now = Math.floor(Date.now() / 1000);
        for (const t of [...this._timers]) {
            if (t.end <= now)
                this._dropTimer(t);
            else
                t.card.detailLabel.text = clock(t.end - now);
        }
        const next = [...this._timers].sort((a, b) => a.end - b.end)[0];
        this._timerText = next ? clock(next.end - now) : '';
        this._updateBar();
        if (next)
            return true;
        this._cancel(this._ticker);
        this._ticker = 0;
        return false;
    }

    _dropTimer(timer) {
        this._timers = this._timers.filter(t => t !== timer);
        timer.card?.destroy();
        this._saveTimers();
        if (!this._timers.length)
            this._timerText = '';
        this._updateBar();
    }

    _cancelTimer(timer) {
        Gio.Subprocess.new(['systemctl', '--user', 'stop', `${timer.unit}.timer`], Gio.SubprocessFlags.STDERR_SILENCE);
        this._dropTimer(timer);
    }

    _cancelTimers() {
        const n = this._timers.length;
        [...this._timers].forEach(t => this._cancelTimer(t));
        return n ? `Cancelled ${n} timer${n > 1 ? 's' : ''}.` : 'There are no timers.';
    }

    _saveTimers() {
        GLib.file_set_contents(TIMERS, JSON.stringify(this._timers.map(({unit, label: l, end}) => ({unit, label: l, end}))));
    }

    _loadTimers() {
        let saved = [];
        try {
            saved = JSON.parse(new TextDecoder().decode(GLib.file_get_contents(TIMERS)[1]));
        } catch {
            return;
        }
        // A timer is only real if systemd still has it (it forgets them on logout).
        for (const t of saved.filter(x => x.end > Date.now() / 1000)) {
            const p = Gio.Subprocess.new(['systemctl', '--user', 'is-active', '--quiet', `${t.unit}.timer`],
                Gio.SubprocessFlags.NONE);
            p.wait_async(null, (proc, res) => {
                proc.wait_finish(res);
                if (proc.get_successful() && this._hands) {
                    this._timers.push(t);
                    this._showTimer(t);
                }
            });
        }
    }
}
