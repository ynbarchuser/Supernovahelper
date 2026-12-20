// Eyes and hands. Runs inside GNOME Shell, so no root daemons or portals are needed on Wayland.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Shell from 'gi://Shell';
import GdkPixbuf from 'gi://GdkPixbuf';

export const RUNTIME = `${GLib.get_user_runtime_dir()}/supernova`;
const BUTTON = {left: Clutter.BUTTON_PRIMARY, right: Clutter.BUTTON_SECONDARY, middle: Clutter.BUTTON_MIDDLE};
const NAMED = {
    ctrl: 'Control_L', control: 'Control_L', shift: 'Shift_L', alt: 'Alt_L', super: 'Super_L', win: 'Super_L',
    enter: 'Return', return: 'Return', esc: 'Escape', escape: 'Escape', tab: 'Tab', space: 'space',
    backspace: 'BackSpace', delete: 'Delete', up: 'Up', down: 'Down', left: 'Left', right: 'Right',
    home: 'Home', end: 'End', pageup: 'Page_Up', pagedown: 'Page_Down',
};

export class Hands {
    constructor() {
        GLib.mkdir_with_parents(RUNTIME, 0o700);
        const backend = global.stage.context?.get_backend?.() ?? Clutter.get_default_backend();
        const seat = backend.get_default_seat();
        this._mouse = seat.create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
        this._keys = seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
        this._heldKeys = new Set();
        this._heldButtons = new Set();
        this._sleeps = new Set();
        this.monitor = global.display.get_primary_monitor();
    }

    destroy() {
        this.releaseAll();
        for (const id of this._sleeps)
            GLib.source_remove(id);
        this._sleeps.clear();
        this._mouse = this._keys = null;
    }

    sleep(ms) {
        return new Promise(resolve => {
            const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
                this._sleeps.delete(id);
                resolve();
                return GLib.SOURCE_REMOVE;
            });
            this._sleeps.add(id);
        });
    }

    async grab(x, y, w, h) {
        const stream = Gio.MemoryOutputStream.new_resizable();
        const shooter = new Shell.Screenshot();
        await new Promise((resolve, reject) => {
            shooter.screenshot_area(x, y, w, h, stream, (o, res) => {
                try {
                    o.screenshot_area_finish(res);
                    resolve();
                } catch (e) {
                    reject(e);
                }
            });
        });
        stream.close(null);
        const input = Gio.MemoryInputStream.new_from_bytes(stream.steal_as_bytes());
        return GdkPixbuf.Pixbuf.new_from_stream(input, null);
    }

    async screenshot() {
        this.monitor = global.display.get_current_monitor();
        const g = global.display.get_monitor_geometry(this.monitor);
        let pix = await this.grab(g.x, g.y, g.width, g.height);
        const scale = Math.min(1, 1366 / pix.get_width());
        if (scale < 1) {
            pix = pix.scale_simple(Math.round(pix.get_width() * scale),
                Math.round(pix.get_height() * scale), GdkPixbuf.InterpType.BILINEAR);
        }
        const path = `${RUNTIME}/screen.jpg`;
        pix.savev(path, 'jpeg', ['quality'], ['85']);
        return path;
    }

    _now() {
        return GLib.get_monotonic_time();
    }

    keyval(name) {
        const n = String(name);
        if (n.length === 1)
            return Clutter.unicode_to_keysym(n.toLowerCase().codePointAt(0));
        const full = NAMED[n.toLowerCase()] ?? n.toUpperCase();
        const v = Clutter[`KEY_${full}`];
        if (v === undefined)
            throw new Error(`unknown key ${n}`);
        return v;
    }

    keyDown(v) {
        this._heldKeys.add(v);
        this._keys.notify_keyval(this._now(), v, Clutter.KeyState.PRESSED);
    }

    keyUp(v) {
        this._heldKeys.delete(v);
        this._keys.notify_keyval(this._now(), v, Clutter.KeyState.RELEASED);
    }

    buttonDown(name = 'left') {
        const b = BUTTON[name] ?? BUTTON.left;
        this._heldButtons.add(b);
        this._mouse.notify_button(this._now(), b, Clutter.ButtonState.PRESSED);
    }

    buttonUp(name = 'left') {
        const b = BUTTON[name] ?? BUTTON.left;
        this._heldButtons.delete(b);
        this._mouse.notify_button(this._now(), b, Clutter.ButtonState.RELEASED);
    }

    releaseAll() {
        if (!this._keys)
            return;
        for (const v of [...this._heldKeys])
            this.keyUp(v);
        for (const b of [...this._heldButtons]) {
            this._mouse.notify_button(this._now(), b, Clutter.ButtonState.RELEASED);
            this._heldButtons.delete(b);
        }
    }

    // x, y: 0..1000 across the monitor of the last screenshot. Glides so you can see it.
    async move(x, y) {
        const g = global.display.get_monitor_geometry(this.monitor);
        const clamp = v => Math.max(0, Math.min(999, Number(v) || 0));
        const tx = g.x + clamp(x) / 1000 * g.width;
        const ty = g.y + clamp(y) / 1000 * g.height;
        const [sx, sy] = global.get_pointer();
        for (let i = 1; i <= 18 && this._mouse; i++) {
            const k = 1 - (1 - i / 18) ** 3;
            this._mouse.notify_absolute_motion(this._now(), sx + (tx - sx) * k, sy + (ty - sy) * k);
            await this.sleep(12);
        }
    }

    async click(button, double) {
        for (let i = 0; i < (double ? 2 : 1); i++) {
            this.buttonDown(button);
            await this.sleep(40);
            this.buttonUp(button);
            await this.sleep(70);
        }
    }

    async combo(text) {
        const keys = String(text).split('+').filter(Boolean).map(k => this.keyval(k.trim()));
        keys.forEach(k => this.keyDown(k));
        await this.sleep(50);
        keys.reverse().forEach(k => this.keyUp(k));
    }

    async type(text) {
        for (const ch of String(text).slice(0, 4000)) {
            if (!this._keys)
                return;
            const v = ch === '\n' ? Clutter.KEY_Return : ch === '\t' ? Clutter.KEY_Tab
                : Clutter.unicode_to_keysym(ch.codePointAt(0));
            this.keyDown(v);
            this.keyUp(v);
            await this.sleep(8);
        }
    }

    async scroll(amount) {
        const dir = amount < 0 ? Clutter.ScrollDirection.UP : Clutter.ScrollDirection.DOWN;
        for (let i = 0; i < Math.min(30, Math.abs(amount)); i++) {
            this._mouse.notify_discrete_scroll(this._now(), dir, Clutter.ScrollSource.WHEEL);
            await this.sleep(30);
        }
    }

    async look(dx, dy) {
        for (let i = 0; i < 10 && this._mouse; i++) {
            this._mouse.notify_relative_motion(this._now(), dx / 10, dy / 10);
            await this.sleep(16);
        }
    }
}
