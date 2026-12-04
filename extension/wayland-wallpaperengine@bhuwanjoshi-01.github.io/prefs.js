// Wayland Wallpaper Engine - GNOME Shell extension preferences
// SPDX-License-Identifier: GPL-3.0-or-later
//
// Exposes all `wwe` configuration keys in a Libadwaita preferences window.
// Changes are written through `wwe config` so `wwe.service` and the extension's
// PauseController pick them up live.

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {CONFIG_PATH, runWwe} from './wwe.js';

const VOLUME_DEBOUNCE_MS = 250;
const FPS_DEBOUNCE_MS = 400;
const RELOAD_DEBOUNCE_MS = 150;

// What "Reset Settings to Defaults" writes. It leaves `source` and the
// wallpaper alone, so the current wallpaper stays.
const DEFAULT_SETTINGS = {
    fps: 30,
    silent: false,
    volume: 50,
    automute: false,
    audio_processing: false,
    pause: 'focus',
    override_wallpaper: false,
    scaling: 'fill',
    gpu: 'igpu',
    backend: 'auto',
    video_player: 'auto',
    disable_mouse: false,
    engine: null,
    extra_args: [],
};

const SCALING_OPTIONS = [
    {value: 'fill', label: 'Fill (crop to cover)'},
    {value: 'fit', label: 'Fit (letterbox)'},
    {value: 'stretch', label: 'Stretch'},
    {value: 'default', label: 'Default (wallpaper decides)'},
];

const PAUSE_OPTIONS = [
    {value: 'focus', label: 'When an app is focused'},
    {value: 'fullscreen', label: 'Only for fullscreen apps'},
    {value: 'never', label: 'Never'},
];

const GPU_OPTIONS = [
    {value: 'igpu', label: 'Integrated GPU'},
    {value: 'dgpu', label: 'Discrete NVIDIA GPU (PRIME offload)'},
];

const VIDEO_PLAYER_OPTIONS = [
    {value: 'auto', label: 'Automatic (mpv on GNOME)'},
    {value: 'mpv', label: 'mpv (hardware-decoded)'},
    {value: 'engine', label: 'linux-wallpaperengine'},
];

const AUDIO_PROCESSING_OPTIONS = [
    {value: false, label: 'Off'},
    {value: 'auto', label: 'Automatic (audio-reactive wallpapers)'},
    {value: true, label: 'Always on'},
];

const BACKEND_OPTIONS = [
    {value: 'auto', label: 'Automatic'},
    {value: 'gnome', label: 'GNOME extension'},
    {value: 'layer-shell', label: 'Layer-shell (wlroots / KWin)'},
];

function normalizeAudioProcessing(value) {
    if (value === true || value === 'true' || value === 'on')
        return true;
    if (value === false || value === 'false' || value === 'off' || value === null || value === undefined)
        return false;
    return 'auto';
}

// Parse a shell-like argument string into an argv array.
export function parseExtraArgs(text) {
    const args = [];
    let current = '';
    let hasToken = false;
    let quote = null;

    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (quote === "'") {
            if (ch === "'")
                quote = null;
            else
                current += ch;
        } else if (quote === '"') {
            if (ch === '"') {
                quote = null;
            } else if (ch === '\\' && i + 1 < text.length && ['"', '\\'].includes(text[i + 1])) {
                current += text[++i];
            } else {
                current += ch;
            }
        } else if (/\s/.test(ch)) {
            if (hasToken) {
                args.push(current);
                current = '';
                hasToken = false;
            }
        } else if (ch === "'" || ch === '"') {
            quote = ch;
            hasToken = true;
        } else if (ch === '\\' && i + 1 < text.length) {
            current += text[++i];
            hasToken = true;
        } else {
            current += ch;
            hasToken = true;
        }
    }

    if (quote !== null)
        throw new Error('Unclosed quote in extra arguments');
    if (hasToken)
        args.push(current);
    return args;
}

export function formatExtraArgs(args) {
    if (!Array.isArray(args) || args.length === 0)
        return '';
    return args.map(arg => {
        const s = String(arg);
        if (s === '' || /[\s"'\\]/.test(s))
            return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
        return s;
    }).join(' ');
}

function makeComboRow({title, subtitle, options, onChange}) {
    const row = new Adw.ComboRow({
        title,
        subtitle,
        model: Gtk.StringList.new(options.map(o => o.label)),
    });
    row.connect('notify::selected', () => {
        const opt = options[row.selected];
        if (opt !== undefined)
            onChange(opt.value);
    });
    return {
        row,
        setValue(value) {
            const idx = options.findIndex(o => o.value === value);
            row.selected = idx >= 0 ? idx : 0;
        },
    };
}

function makeSwitchRow({title, subtitle, onChange}) {
    const row = new Adw.SwitchRow({title, subtitle});
    row.connect('notify::active', () => onChange(row.active));
    return {
        row,
        setValue(value) {
            row.active = Boolean(value);
        },
    };
}

export default class WaylandWallpaperEnginePreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        window.set_search_enabled(true);
        window.set_default_size(620, 660);

        const cancellable = new Gio.Cancellable();
        const pendingWrites = new Map();
        let syncing = false;
        let writing = false;
        let volumeTimeoutId = 0;
        let fpsTimeoutId = 0;
        let reloadTimeoutId = 0;
        let pendingVolume = null;
        let pendingFps = null;
        let lastEngineText = '';
        let lastExtraArgsText = '';

        const showToast = title => {
            window.add_toast(new Adw.Toast({title}));
        };

        const flushWrites = async (useCancellable = true) => {
            if (writing || pendingWrites.size === 0)
                return;
            writing = true;
            try {
                while (pendingWrites.size > 0) {
                    const batch = new Map(pendingWrites);
                    pendingWrites.clear();
                    const pairs = [...batch.entries()].map(([k, v]) => `${k}=${JSON.stringify(v)}`);
                    try {
                        await runWwe(['config', ...pairs], useCancellable ? cancellable : null);
                    } catch (e) {
                        if (!cancellable.is_cancelled()) {
                            console.error(`[wayland-wallpaperengine] ${e.message}`);
                            showToast(`Failed to save setting: ${e.message}`);
                        }
                    }
                }
            } finally {
                writing = false;
            }
        };

        const queueWrite = updates => {
            if (syncing)
                return;
            for (const [k, v] of Object.entries(updates))
                pendingWrites.set(k, v);
            flushWrites();
        };

        // Page 1: General
        const generalPage = new Adw.PreferencesPage({
            title: 'General',
            icon_name: 'preferences-desktop-wallpaper-symbolic',
        });

        const errorGroup = new Adw.PreferencesGroup({visible: false});
        const errorRow = new Adw.ActionRow({
            title: 'wwe command unavailable',
            subtitle: 'Install wwe with install.sh to configure Wayland Wallpaper Engine.',
            use_markup: false,
        });
        errorRow.add_prefix(new Gtk.Image({
            icon_name: 'dialog-warning-symbolic',
            css_classes: ['warning'],
        }));
        errorGroup.add(errorRow);
        generalPage.add(errorGroup);

        const sourceGroup = new Adw.PreferencesGroup({
            title: 'Wallpaper Source',
        });
        const followSwitch = makeSwitchRow({
            title: 'Follow the Wallpaper Engine app',
            subtitle: 'Use the wallpaper selected in Steam\'s Wallpaper Engine app when available',
            onChange: active => queueWrite({source: active ? 'wallpaper-engine' : 'manual'}),
        });
        sourceGroup.add(followSwitch.row);
        generalPage.add(sourceGroup);

        const displayGroup = new Adw.PreferencesGroup({
            title: 'Display &amp; Playback',
        });
        const scalingCombo = makeComboRow({
            title: 'Scaling',
            subtitle: 'How the wallpaper is fitted to your monitor',
            options: SCALING_OPTIONS,
            onChange: value => queueWrite({scaling: value}),
        });
        displayGroup.add(scalingCombo.row);

        const fpsAdjustment = new Gtk.Adjustment({
            lower: 1,
            upper: 240,
            step_increment: 5,
            page_increment: 15,
            value: DEFAULT_SETTINGS.fps,
        });
        const fpsRow = new Adw.SpinRow({
            title: 'Frame Rate Limit',
            subtitle: 'Target FPS for scene and web wallpapers',
            adjustment: fpsAdjustment,
            numeric: true,
        });
        fpsRow.connect('notify::value', () => {
            if (syncing)
                return;
            const fps = Math.round(fpsRow.value);
            pendingFps = fps;
            if (fpsTimeoutId)
                GLib.Source.remove(fpsTimeoutId);
            fpsTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, FPS_DEBOUNCE_MS, () => {
                fpsTimeoutId = 0;
                const value = pendingFps;
                pendingFps = null;
                if (value !== null)
                    queueWrite({fps: value});
                return GLib.SOURCE_REMOVE;
            });
        });
        displayGroup.add(fpsRow);

        const pauseCombo = makeComboRow({
            title: 'Pause Playback',
            subtitle: 'Monitors with no windows keep playing when paused on app focus',
            options: PAUSE_OPTIONS,
            onChange: value => queueWrite({pause: value}),
        });
        displayGroup.add(pauseCombo.row);

        const overrideWallpaperSwitch = makeSwitchRow({
            title: 'Override Wallpaper Image',
            subtitle: 'Save a snapshot of the active wallpaper as GNOME\'s static desktop and lock screen background; restores your original image when turned off',
            onChange: active => queueWrite({override_wallpaper: active}),
        });
        displayGroup.add(overrideWallpaperSwitch.row);
        generalPage.add(displayGroup);

        const graphicsGroup = new Adw.PreferencesGroup({
            title: 'Graphics &amp; Video',
        });
        const gpuCombo = makeComboRow({
            title: 'GPU',
            subtitle: 'Discrete NVIDIA GPU uses PRIME render offload',
            options: GPU_OPTIONS,
            onChange: value => queueWrite({gpu: value}),
        });
        graphicsGroup.add(gpuCombo.row);

        const videoPlayerCombo = makeComboRow({
            title: 'Video Player',
            subtitle: 'Automatic uses hardware-decoded mpv on GNOME',
            options: VIDEO_PLAYER_OPTIONS,
            onChange: value => queueWrite({video_player: value}),
        });
        graphicsGroup.add(videoPlayerCombo.row);
        generalPage.add(graphicsGroup);

        // Page 2: Audio & Input
        const audioPage = new Adw.PreferencesPage({
            title: 'Audio & Input',
            icon_name: 'audio-volume-high-symbolic',
        });

        const audioGroup = new Adw.PreferencesGroup({
            title: 'Audio',
        });
        const silentSwitch = makeSwitchRow({
            title: 'Mute Wallpaper Audio',
            subtitle: 'Silence the wallpaper without losing your saved volume level',
            onChange: active => queueWrite({silent: active}),
        });
        audioGroup.add(silentSwitch.row);

        const volumeRow = new Adw.ActionRow({
            title: 'Volume',
            subtitle: 'Applied live without restarting the wallpaper',
        });
        const volumeAdjustment = new Gtk.Adjustment({
            lower: 0,
            upper: 100,
            step_increment: 5,
            page_increment: 10,
            value: DEFAULT_SETTINGS.volume,
        });
        const volumeScale = new Gtk.Scale({
            orientation: Gtk.Orientation.HORIZONTAL,
            adjustment: volumeAdjustment,
            digits: 0,
            draw_value: false,
            width_request: 180,
            valign: Gtk.Align.CENTER,
        });
        const volumeLabel = new Gtk.Label({
            label: `${DEFAULT_SETTINGS.volume}%`,
            width_chars: 4,
            xalign: 1,
            valign: Gtk.Align.CENTER,
            css_classes: ['dim-label', 'numeric'],
        });
        volumeScale.connect('value-changed', () => {
            const vol = Math.round(volumeScale.get_value());
            volumeLabel.label = `${vol}%`;
            if (syncing)
                return;
            // Dragging the slider above 0 while muted unmutes automatically.
            const unmute = vol > 0 && silentSwitch.row.active;
            if (unmute) {
                syncing = true;
                silentSwitch.setValue(false);
                syncing = false;
            }
            pendingVolume = unmute ? {volume: vol, silent: false} : {volume: vol};
            if (volumeTimeoutId)
                GLib.Source.remove(volumeTimeoutId);
            volumeTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, VOLUME_DEBOUNCE_MS, () => {
                volumeTimeoutId = 0;
                const updates = pendingVolume;
                pendingVolume = null;
                if (updates !== null)
                    queueWrite(updates);
                return GLib.SOURCE_REMOVE;
            });
        });
        volumeRow.add_suffix(volumeScale);
        volumeRow.add_suffix(volumeLabel);
        audioGroup.add(volumeRow);

        const automuteSwitch = makeSwitchRow({
            title: 'Mute While Other Apps Play Audio',
            subtitle: 'Automatically silence the wallpaper when another application outputs sound',
            onChange: active => queueWrite({automute: active}),
        });
        audioGroup.add(automuteSwitch.row);

        const audioProcCombo = makeComboRow({
            title: 'Audio-Reactive Visualisers',
            subtitle: 'Records speaker output (shows GNOME\'s microphone indicator while active)',
            options: AUDIO_PROCESSING_OPTIONS,
            onChange: value => queueWrite({audio_processing: value}),
        });
        audioGroup.add(audioProcCombo.row);
        audioPage.add(audioGroup);

        const inputGroup = new Adw.PreferencesGroup({
            title: 'Mouse Interaction',
        });
        const disableMouseSwitch = makeSwitchRow({
            title: 'Disable Mouse Interaction',
            subtitle: 'Turns off cursor tracking, desktop clicks, and camera parallax',
            onChange: active => queueWrite({disable_mouse: active}),
        });
        inputGroup.add(disableMouseSwitch.row);
        audioPage.add(inputGroup);

        // Page 3: Advanced
        const advancedPage = new Adw.PreferencesPage({
            title: 'Advanced',
            icon_name: 'preferences-system-symbolic',
        });

        const rendererGroup = new Adw.PreferencesGroup({
            title: 'Renderer',
            description: 'Leave the engine path empty to auto-detect ~/.local/opt/linux-wallpaperengine or PATH. Extra arguments are appended to linux-wallpaperengine.',
        });
        const backendCombo = makeComboRow({
            title: 'Backend',
            subtitle: 'Automatic uses this extension on GNOME Wayland and layer-shell elsewhere',
            options: BACKEND_OPTIONS,
            onChange: value => queueWrite({backend: value}),
        });
        rendererGroup.add(backendCombo.row);

        const engineRow = new Adw.EntryRow({
            title: 'Engine Executable Path',
            show_apply_button: true,
        });
        const clearEngineButton = new Gtk.Button({
            icon_name: 'edit-clear-symbolic',
            valign: Gtk.Align.CENTER,
            tooltip_text: 'Use auto-detected engine',
            css_classes: ['flat'],
            visible: false,
        });
        const browseEngineButton = new Gtk.Button({
            icon_name: 'document-open-symbolic',
            valign: Gtk.Align.CENTER,
            tooltip_text: 'Choose linux-wallpaperengine executable',
            css_classes: ['flat'],
        });
        engineRow.add_suffix(clearEngineButton);
        engineRow.add_suffix(browseEngineButton);

        engineRow.connect('notify::text', () => {
            clearEngineButton.visible = engineRow.text.trim().length > 0;
        });
        engineRow.connect('apply', () => {
            const trimmed = engineRow.text.trim();
            lastEngineText = trimmed;
            queueWrite({engine: trimmed || null});
            showToast(trimmed ? 'Engine path saved' : 'Using auto-detected engine');
        });
        clearEngineButton.connect('clicked', () => {
            syncing = true;
            engineRow.text = '';
            lastEngineText = '';
            clearEngineButton.visible = false;
            syncing = false;
            queueWrite({engine: null});
            showToast('Using auto-detected engine');
        });
        browseEngineButton.connect('clicked', () => {
            const dialog = new Gtk.FileDialog({
                title: 'Select linux-wallpaperengine Executable',
            });
            const currentPath = engineRow.text.trim();
            const defaultDir = GLib.build_filenamev([
                GLib.get_home_dir(), '.local', 'opt', 'linux-wallpaperengine',
            ]);
            const startFile = currentPath
                ? Gio.File.new_for_path(currentPath).get_parent()
                : Gio.File.new_for_path(defaultDir);
            if (startFile?.query_exists(null))
                dialog.set_initial_folder(startFile);

            dialog.open(window, cancellable, (d, res) => {
                let file;
                try {
                    file = d.open_finish(res);
                } catch {
                    return; // dismissed or cancelled
                }
                const path = file?.get_path();
                if (!path)
                    return;
                syncing = true;
                engineRow.text = path;
                lastEngineText = path;
                clearEngineButton.visible = true;
                syncing = false;
                queueWrite({engine: path});
                showToast('Engine path saved');
            });
        });
        rendererGroup.add(engineRow);

        const extraArgsRow = new Adw.EntryRow({
            title: 'Extra Engine Arguments',
            show_apply_button: true,
        });
        extraArgsRow.connect('notify::text', () => {
            extraArgsRow.remove_css_class('error');
        });
        extraArgsRow.connect('apply', () => {
            try {
                const parsed = parseExtraArgs(extraArgsRow.text);
                extraArgsRow.remove_css_class('error');
                const formatted = formatExtraArgs(parsed);
                syncing = true;
                extraArgsRow.text = formatted;
                lastExtraArgsText = formatted;
                syncing = false;
                queueWrite({extra_args: parsed});
                showToast('Extra arguments saved');
            } catch (e) {
                extraArgsRow.add_css_class('error');
                showToast(e.message);
            }
        });
        rendererGroup.add(extraArgsRow);
        advancedPage.add(rendererGroup);

        const maintenanceGroup = new Adw.PreferencesGroup({
            title: 'Service &amp; Maintenance',
        });

        const restartRow = new Adw.ActionRow({
            title: 'Restart Wallpaper Service',
            subtitle: 'Reloads wwe.service (useful after monitor or resolution changes)',
        });
        const restartButton = new Gtk.Button({
            label: 'Restart',
            valign: Gtk.Align.CENTER,
        });
        restartButton.connect('clicked', async () => {
            restartButton.sensitive = false;
            try {
                await runWwe(['restart'], cancellable);
                if (!cancellable.is_cancelled())
                    showToast('Wallpaper service restarted');
            } catch (e) {
                if (!cancellable.is_cancelled())
                    showToast(`Restart failed: ${e.message}`);
            } finally {
                if (!cancellable.is_cancelled())
                    restartButton.sensitive = true;
            }
        });
        restartRow.add_suffix(restartButton);
        maintenanceGroup.add(restartRow);

        const configRow = new Adw.ActionRow({
            title: 'Configuration File',
            subtitle: CONFIG_PATH,
            subtitle_selectable: true,
            use_markup: false,
        });
        const openConfigButton = new Gtk.Button({
            icon_name: 'document-open-symbolic',
            valign: Gtk.Align.CENTER,
            tooltip_text: 'Open configuration file',
        });
        openConfigButton.connect('clicked', () => {
            const cfgFile = Gio.File.new_for_path(CONFIG_PATH);
            const target = cfgFile.query_exists(null) ? cfgFile : cfgFile.get_parent();
            if (target?.query_exists(null))
                Gio.AppInfo.launch_default_for_uri_async(target.get_uri(), null, null, null);
            else
                showToast('Configuration file has not been created yet');
        });
        configRow.add_suffix(openConfigButton);
        maintenanceGroup.add(configRow);

        const resetRow = new Adw.ActionRow({
            title: 'Reset Settings to Defaults',
            subtitle: 'Restores all settings while keeping your current wallpaper',
        });
        const resetButton = new Gtk.Button({
            label: 'Reset',
            valign: Gtk.Align.CENTER,
            css_classes: ['destructive-action'],
        });
        resetButton.connect('clicked', () => {
            const dialog = new Adw.AlertDialog({
                heading: 'Reset settings to defaults?',
                body: 'All settings will be restored to their default values. Your current wallpaper selection will be kept.',
            });
            dialog.add_response('cancel', 'Cancel');
            dialog.add_response('reset', 'Reset');
            dialog.set_response_appearance('reset', Adw.ResponseAppearance.DESTRUCTIVE);
            dialog.set_default_response('cancel');
            dialog.set_close_response('cancel');
            dialog.choose(window, cancellable, (d, res) => {
                let response;
                try {
                    response = d.choose_finish(res);
                } catch {
                    return;
                }
                if (response !== 'reset')
                    return;
                applyConfig(DEFAULT_SETTINGS, true);
                queueWrite(DEFAULT_SETTINGS);
                showToast('Settings reset to defaults');
            });
        });
        resetRow.add_suffix(resetButton);
        maintenanceGroup.add(resetRow);
        advancedPage.add(maintenanceGroup);

        window.add(generalPage);
        window.add(audioPage);
        window.add(advancedPage);

        // Load & watch config
        const interactiveGroups = [
            sourceGroup, displayGroup, graphicsGroup,
            audioGroup, inputGroup, rendererGroup, maintenanceGroup,
        ];

        const setControlsSensitive = sensitive => {
            for (const group of interactiveGroups)
                group.sensitive = sensitive;
        };

        const applyConfig = (cfg, forceEntries = false) => {
            syncing = true;
            try {
                if (cfg.source !== undefined)
                    followSwitch.setValue(cfg.source === 'wallpaper-engine');
                scalingCombo.setValue(cfg.scaling ?? DEFAULT_SETTINGS.scaling);
                fpsRow.value = Number(cfg.fps ?? DEFAULT_SETTINGS.fps);
                pauseCombo.setValue(cfg.pause ?? DEFAULT_SETTINGS.pause);
                overrideWallpaperSwitch.setValue(Boolean(cfg.override_wallpaper ?? DEFAULT_SETTINGS.override_wallpaper));
                gpuCombo.setValue(cfg.gpu ?? DEFAULT_SETTINGS.gpu);
                videoPlayerCombo.setValue(cfg.video_player ?? DEFAULT_SETTINGS.video_player);

                silentSwitch.setValue(Boolean(cfg.silent ?? DEFAULT_SETTINGS.silent));
                const vol = Math.max(0, Math.min(100, Math.round(Number(cfg.volume ?? DEFAULT_SETTINGS.volume))));
                volumeScale.set_value(vol);
                volumeLabel.label = `${vol}%`;
                automuteSwitch.setValue(Boolean(cfg.automute ?? DEFAULT_SETTINGS.automute));
                audioProcCombo.setValue(normalizeAudioProcessing(cfg.audio_processing));
                disableMouseSwitch.setValue(Boolean(cfg.disable_mouse ?? DEFAULT_SETTINGS.disable_mouse));

                backendCombo.setValue(cfg.backend ?? DEFAULT_SETTINGS.backend);

                const engineText = cfg.engine ? String(cfg.engine) : '';
                if (forceEntries || engineRow.text === lastEngineText) {
                    engineRow.text = engineText;
                    lastEngineText = engineText;
                    clearEngineButton.visible = engineText.length > 0;
                }

                const extraText = formatExtraArgs(cfg.extra_args);
                if (forceEntries || extraArgsRow.text === lastExtraArgsText) {
                    extraArgsRow.text = extraText;
                    lastExtraArgsText = extraText;
                    extraArgsRow.remove_css_class('error');
                }
            } finally {
                syncing = false;
            }
        };

        const loadConfig = async () => {
            try {
                const stdout = await runWwe(['config'], cancellable);
                if (cancellable.is_cancelled())
                    return;
                const cfg = JSON.parse(stdout);
                errorGroup.visible = false;
                setControlsSensitive(true);
                applyConfig(cfg);
            } catch (e) {
                if (cancellable.is_cancelled())
                    return;
                console.error(`[wayland-wallpaperengine] ${e.message}`);
                errorRow.subtitle = `${e.message}. Make sure wwe is installed (install.sh).`;
                errorGroup.visible = true;
                setControlsSensitive(false);
            }
        };

        let configMonitor = null;
        let configMonitorId = 0;
        try {
            const configFile = Gio.File.new_for_path(CONFIG_PATH);
            configMonitor = configFile.monitor_file(Gio.FileMonitorFlags.WATCH_MOVES, null);
            configMonitorId = configMonitor.connect('changed', () => {
                if (writing || pendingWrites.size > 0 || volumeTimeoutId || fpsTimeoutId)
                    return;
                if (reloadTimeoutId)
                    GLib.Source.remove(reloadTimeoutId);
                reloadTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, RELOAD_DEBOUNCE_MS, () => {
                    reloadTimeoutId = 0;
                    if (!writing && pendingWrites.size === 0)
                        loadConfig();
                    return GLib.SOURCE_REMOVE;
                });
            });
        } catch {
            // Live reload is optional if the config directory cannot be monitored yet.
        }

        window.connect('close-request', () => {
            if (reloadTimeoutId) {
                GLib.Source.remove(reloadTimeoutId);
                reloadTimeoutId = 0;
            }
            if (volumeTimeoutId) {
                GLib.Source.remove(volumeTimeoutId);
                volumeTimeoutId = 0;
                if (pendingVolume !== null) {
                    for (const [k, v] of Object.entries(pendingVolume))
                        pendingWrites.set(k, v);
                    pendingVolume = null;
                }
            }
            if (fpsTimeoutId) {
                GLib.Source.remove(fpsTimeoutId);
                fpsTimeoutId = 0;
                if (pendingFps !== null) {
                    pendingWrites.set('fps', pendingFps);
                    pendingFps = null;
                }
            }
            if (pendingWrites.size > 0)
                flushWrites(false);

            if (configMonitor) {
                configMonitor.disconnect(configMonitorId);
                configMonitor.cancel();
                configMonitor = null;
            }
            cancellable.cancel();
            return false;
        });

        loadConfig();
    }
}
