import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const expand = p => p.replace(/^~/, GLib.get_home_dir());

function listModels(dir, depth = 0, found = {models: [], eyes: []}) {
    try {
        const it = Gio.File.new_for_path(dir).enumerate_children('standard::name,standard::type', 0, null);
        let info;
        while ((info = it.next_file(null))) {
            const name = info.get_name();
            if (info.get_file_type() === Gio.FileType.DIRECTORY && depth < 3)
                listModels(`${dir}/${name}`, depth + 1, found);
            else if (name.endsWith('.gguf') && name.toLowerCase().includes('mmproj'))
                found.eyes.push(name);
            else if (name.endsWith('.gguf') && (!/-\d{5}-of-\d{5}/.test(name) || name.includes('-00001-of-')))
                found.models.push(name);
        }
    } catch {
        // folder does not exist yet
    }
    return found;
}

export default class SupernovaPrefs extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const s = this.getSettings();
        window.set_default_size(640, 780);
        const page = new Adw.PreferencesPage();
        window.add(page);
        const group = (title, description = '') => {
            const g = new Adw.PreferencesGroup({title, description});
            page.add(g);
            return g;
        };

        const brain = group('Model', 'Put your .gguf files in this folder. To let Supernova see the screen, also add the matching mmproj .gguf.');
        const folder = new Adw.ActionRow({title: 'Model folder', subtitle_lines: 2});
        const openButton = new Gtk.Button({label: 'Open', valign: Gtk.Align.CENTER});
        const choose = new Gtk.Button({label: 'Choose…', valign: Gtk.Align.CENTER, css_classes: ['suggested-action']});
        folder.add_suffix(openButton);
        folder.add_suffix(choose);
        brain.add(folder);
        const pick = new Adw.ComboRow({title: 'Model'});
        brain.add(pick);
        const eyes = new Adw.ActionRow({title: 'Vision'});
        brain.add(eyes);

        let names = [''];
        let filling = false;
        const refresh = () => {
            filling = true;
            const dir = expand(s.get_string('model-dir'));
            folder.subtitle = dir;
            const found = listModels(dir);
            names = ['', ...found.models.sort()];
            pick.model = Gtk.StringList.new(['Automatic', ...names.slice(1)]);
            pick.selected = Math.max(0, names.indexOf(s.get_string('model')));
            pick.subtitle = found.models.length ? '' : 'No .gguf models in this folder yet';
            eyes.subtitle = found.eyes.length ? `Found ${found.eyes.join(', ')}` : 'No mmproj file: Supernova can chat and act but cannot see';
            filling = false;
        };
        pick.connect('notify::selected', () => {
            if (!filling)
                s.set_string('model', names[pick.selected] ?? '');
        });
        openButton.connect('clicked', () => {
            const dir = expand(s.get_string('model-dir'));
            GLib.mkdir_with_parents(dir, 0o755);
            Gio.AppInfo.launch_default_for_uri(Gio.File.new_for_path(dir).get_uri(), null);
        });
        choose.connect('clicked', () => {
            const dialog = new Gtk.FileDialog({title: 'Folder with your .gguf models'});
            dialog.select_folder(window, null, (d, res) => {
                try {
                    s.set_string('model-dir', d.select_folder_finish(res).get_path());
                    s.set_string('model', '');
                    refresh();
                } catch {
                    // closed without choosing
                }
            });
        });
        refresh();

        const perms = group('Permissions');
        const toggle = (g, key, title, subtitle) => {
            const row = new Adw.SwitchRow({title, subtitle});
            s.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
            g.add(row);
        };
        toggle(perms, 'autopilot', 'Autopilot: do not ask before actions',
            'Commands, installs, files, mouse and keyboard run without asking. It still asks before anything that can wipe data or touch private files. The system password box still appears.');
        toggle(perms, 'live', 'Live screen view', 'Send a fresh look at your screen with every message');

        const feel = group('Behaviour');
        toggle(feel, 'hot-corner', 'Open from the top-right corner', 'Off by default. Rest the mouse in the very corner');
        const number = (key, title, subtitle, lower, upper, step) => {
            const row = Adw.SpinRow.new_with_range(lower, upper, step);
            row.title = title;
            row.subtitle = subtitle;
            s.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
            feel.add(row);
        };
        number('idle-minutes', 'Unload model after (minutes)', 'Frees all RAM and VRAM', 1, 120, 1);
        number('context-size', 'Context size', 'Lower it if the model does not fit your memory', 4096, 131072, 4096);
        number('max-steps', 'Most actions per task', '', 5, 200, 5);
        const extra = new Adw.EntryRow({title: 'Extra llama-server options (advanced)'});
        s.bind('extra-args', extra, 'text', Gio.SettingsBindFlags.DEFAULT);
        feel.add(extra);

        group('Shortcuts', 'F3 opens Supernova (fullscreen games keep F3).\nSuper+Shift+Esc stops every action and bot.');
    }
}
