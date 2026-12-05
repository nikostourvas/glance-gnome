// Hover previews: hovering a parking tile grows it in place to its app's
// real size (1:1, so sharp and as easy to use as at full size; shrunk only
// if it is larger than the screen; Glance grows it 2.5x), against its
// screen edge, centered on its spot. The
// other tiles in its line (a column at a side, a row at the top or bottom) move
// aside, so the pointer can roam the preview (Glance leaves them under
// it). The first preview opens after previewDelay; moving onto another tile
// switches at once; leaving shrinks it after previewGrace, unless a menu or
// dialog of it is open (it stays under it until that closes). A tile another
// window covers under the pointer (a fullscreen video, say) doesn't open:
// hovering there is hovering that window. Glance's kwin/previews.cpp and
// docs/hover-previews.md.
//
// X11 apps get clicks where their frame is, at 1:1, not where they are
// drawn. So that a stash or tile of one can be used as drawn, small, its
// (invisible) frame follows the pointer over it: placed so that the
// point of the app under the pointer is the one drawn there. It stays put
// while a button is held, so a press, drag and release go to one place.
// (A preview is drawn at 1:1, so its frame is simply under it.)

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as G from './geometry.js';
import {POPUP_TYPES, frameRect} from './draw.js';
import {screenOf, workAreaOf} from './parking.js';

const BUTTONS = Clutter.ModifierType.BUTTON1_MASK | Clutter.ModifierType.BUTTON2_MASK |
    Clutter.ModifierType.BUTTON3_MASK | Clutter.ModifierType.BUTTON4_MASK | Clutter.ModifierType.BUTTON5_MASK;

function contains(r, x, y) {
    return x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height;
}

function isX11(window) {
    return window.get_client_type() === Meta.WindowClientType.X11;
}

export class HoverPreviews {
    constructor(parking) {
        this._parking = parking;
        // The previewed window, the one the pointer waits on to open, and
        // the tiles moved aside for the preview.
        this._preview = null;
        this._candidate = null;
        this._aside = new Set();
        // Menus and dialogs of the preview watched for closing (see
        // _heldOpenBy).
        this._watched = new Set();
        this._recheck = 0;
        this._openTimer = 0;
        this._closeTimer = 0;
        global.backend.get_cursor_tracker().connectObject(
            'position-invalidated', () => this._update(), this);
    }

    destroy() {
        global.backend.get_cursor_tracker().disconnectObject(this);
        for (const w of this._watched)
            w.disconnectObject(this);
        this._watched.clear();
        if (this._recheck)
            GLib.source_remove(this._recheck);
        this._stopOpen();
        this._stopClose();
        this._clearAside();
        this._preview = this._candidate = null;
    }

    // The previewed window, if it still is one (a drag or close ends it
    // elsewhere; its column then goes back home).
    _current() {
        if (this._preview && !this._parking.get(this._preview)?.preview) {
            this._preview = null;
            this._clearAside();
        }
        return this._preview;
    }

    // The parking tile drawn at (x, y) (where it is headed: home, or moved
    // aside), half the gap around it included so moving along the column
    // never falls between two; where tiles overlap (a crowded line), the
    // one on top.
    _iconAt(x, y) {
        const workspace = global.workspace_manager.get_active_workspace();
        const found = [];
        for (const [window, parked] of this._parking.entries()) {
            if (!this._parking.isParked(window) || window.minimized || !window.located_on_workspace(workspace))
                continue;
            const spot = parked.aside ?? parked.shown;
            if (contains({...spot, y: spot.y - G.arrangeGap / 2, height: spot.height + G.arrangeGap}, x, y))
                found.push(window);
        }
        if (found.length < 2)
            return found[0] ?? null;
        // Within one: those it actually covers first, then the top.
        const inside = found.filter(w => contains(this._parking.get(w).aside ?? this._parking.get(w).shown, x, y));
        return global.display.sort_windows_by_stacking(inside.length ? inside : found).at(-1);
    }

    // The menus, dialogs and tooltips `window` has open: shown windows
    // transient for it (or for one of them); X11 menus may not say whose
    // they are (or even that they are menus), so also menus and
    // override-redirect windows of its process that don't.
    _ownWindows(window) {
        const workspace = global.workspace_manager.get_active_workspace();
        return global.get_window_actors().map(a => a.meta_window).filter(w => w !== window &&
            w.showing_on_its_workspace() && w.located_on_workspace(workspace) &&
            (w.find_root_ancestor() === window ||
             (!w.get_transient_for() && (w.is_override_redirect() || POPUP_TYPES.has(w.get_window_type())) &&
              w.get_pid() === window.get_pid())));
    }

    // Whether a window other than a tile, or than the menus and dialogs of
    // `window`, is drawn over `window` at (x, y): above it in the stack, its
    // drawing there.
    _coveredAt(window, x, y) {
        const workspace = global.workspace_manager.get_active_workspace();
        const own = new Set(this._ownWindows(window));
        const windows = global.display.sort_windows_by_stacking(global.get_window_actors()
            .map(a => a.meta_window)
            .filter(w => w === window || (w.showing_on_its_workspace() && w.located_on_workspace(workspace) &&
                !this._parking.isParked(w) && !own.has(w))));
        return windows.slice(windows.indexOf(window) + 1)
            .some(w => contains(this._parking.drawnRect(w), x, y));
    }

    // Whether the preview of `window` stays whatever the pointer does: while
    // a menu or dialog of it is open (not just a tooltip), so it opens, over
    // the window at full size, and can be used. When the last one goes, the
    // pointer decides again.
    _heldOpenBy(window) {
        const own = this._ownWindows(window).filter(w => w.get_window_type() !== Meta.WindowType.TOOLTIP);
        for (const w of own) {
            if (this._watched.has(w))
                continue;
            this._watched.add(w);
            w.connectObject('unmanaged', () => {
                w.disconnectObject(this);
                this._watched.delete(w);
                if (!this._recheck)
                    this._recheck = this._after(50, () => {
                        this._recheck = 0;
                        this._update();
                    });
            }, this);
        }
        return own.length > 0;
    }

    // The stash or tile of an X11 app drawn at (x, y), if no other window
    // is over it there.
    _x11HeldAt(x, y) {
        const workspace = global.workspace_manager.get_active_workspace();
        const windows = global.display.sort_windows_by_stacking(global.get_window_actors()
            .map(a => a.meta_window)
            .filter(w => !w.minimized && w.located_on_workspace(workspace) &&
                w.get_window_type() === Meta.WindowType.NORMAL));
        for (const window of windows.reverse()) {
            if (!contains(this._parking.drawnRect(window), x, y))
                continue;
            const held = this._parking.isStashed(window) || this._parking.isParked(window);
            // A preview's frame is put under it by setPreview.
            return held && isX11(window) && !this._parking.get(window).preview ? window : null;
        }
        return null;
    }

    // Moves the frame of the X11 stash or tile `window` so that the point of the
    // app under the pointer (x, y) is the one drawn there.
    _alignX11(window, x, y) {
        const drawn = this._parking.drawnRect(window);
        const frame = frameRect(window);
        const scale = drawn.width / frame.width;
        const frameX = Math.round(x - (x - drawn.x) / scale);
        const frameY = Math.round(y - (y - drawn.y) / scale);
        if (frameX !== frame.x || frameY !== frame.y)
            window.move_frame(true, frameX, frameY);
    }

    // On every pointer motion: open, switch or close previews. Anywhere on
    // the preview, it stays.
    _update() {
        const preview = this._current();
        const [x, y, mods] = global.get_pointer();
        if ((mods & BUTTONS) !== 0 || global.display.is_grabbed() || Main.overview.visible ||
            Main.sessionMode.isLocked) {
            this._stopOpen();
            return;
        }
        const held = this._x11HeldAt(x, y);
        if (held)
            this._alignX11(held, x, y);
        if (preview && (this._heldOpenBy(preview) ||
            (contains(this._parking.get(preview).preview, x, y) && !this._coveredAt(preview, x, y)))) {
            this._stopOpen();
            this._stopClose();
            return;
        }
        let icon = this._iconAt(x, y);
        if (icon && this._coveredAt(icon, x, y))
            icon = null;
        if (!icon) {
            this._stopOpen();
            this._candidate = null;
            if (preview && !this._closeTimer)
                this._closeTimer = this._after(G.previewGrace, () => {
                    this._closeTimer = 0;
                    const current = this._current();
                    if (current)
                        this._close(current);
                });
            return;
        }
        this._stopClose();
        if (icon === preview) {
            this._stopOpen();
        } else if (preview) {
            this._stopOpen();
            this._open(icon);
        } else if (icon !== this._candidate || !this._openTimer) {
            this._stopOpen();
            this._candidate = icon;
            this._openTimer = this._after(G.previewDelay, () => {
                this._openTimer = 0;
                const [px, py] = global.get_pointer();
                if (this._candidate && this._parking.isParked(this._candidate) &&
                    !this._coveredAt(this._candidate, px, py))
                    this._open(this._candidate);
            });
        }
    }

    // The app at its real size (no taller than the work area, no wider than
    // the screen; at 1:1 its frame goes there too, see
    // ParkedWindows.setPreview), against its edge, centered along it on its
    // spot (where it is now, home or aside), but moved to leave room for at
    // least one tile of its line on each side, as long as the pointer stays
    // on it; on whole pixels, so the frame can go there too.
    _previewRect(window) {
        const parked = this._parking.get(window);
        const {edge} = parked;
        const screen = screenOf(parked.monitor);
        const area = workAreaOf(parked.monitor);
        const frame = frameRect(window);
        const spot = parked.aside ?? parked.shown;
        const scale = Math.min(1, area.height / frame.height, screen.width / frame.width);
        const rect = {width: frame.width * scale, height: frame.height * scale};
        // Across its line: against the edge.
        if (edge === G.Edge.TOP)
            rect.y = area.y;
        else if (edge === G.Edge.BOTTOM)
            rect.y = area.y + area.height - rect.height;
        else
            rect.x = edge === G.Edge.LEFT ? spot.x : spot.x + spot.width - rect.width;

        // Along it: centered on its spot, leaving room for a tile on each
        // side, the pointer on it.
        const {pos, size} = G.lineAxis(edge);
        const bounds = G.lineBounds(edge, screen, area);
        const line = this._parking.lineOf(window);
        const index = line.indexOf(window);
        const room = windows => windows.length
            ? Math.max(...windows.map(w => this._parking.get(w).shown[size])) + G.arrangeGap
            : 0;
        const low = bounds.start + room(line.slice(0, index));
        const high = bounds.start + bounds.length - room(line.slice(index + 1)) - rect[size];
        let start = spot[pos] + spot[size] / 2 - rect[size] / 2;
        if (low <= high)
            start = G.clamp(start, low, high);
        const [pointerX, pointerY] = global.get_pointer();
        const pointer = pos === 'x' ? pointerX : pointerY;
        const margin = 20;
        start = G.clamp(start, pointer + margin - rect[size], pointer - margin);
        rect[pos] = G.clamp(start, bounds.start, Math.max(bounds.start, bounds.start + bounds.length - rect[size]));
        return {...rect, x: Math.round(rect.x), y: Math.round(rect.y)};
    }

    _open(window) {
        const old = this._current();
        if (old && old !== window)
            this._parking.setPreview(old, null);
        this._candidate = null;
        const rect = this._previewRect(window);
        this._parking.setPreview(window, rect);
        this._preview = window;
        window.raise();
        this._moveAside(window, rect);
    }

    _close(window) {
        this._parking.setPreview(window, null);
        if (window === this._preview)
            this._preview = null;
        this._clearAside();
    }

    // The other tiles of the previewed window's line, before and after the
    // preview `rect` (above and below it in a column, left and right of it
    // in a row), in their order, arrangeGap apart, closing up if
    // there isn't room, never onto the preview unless there's no room at
    // all.
    _moveAside(window, rect) {
        const parked = this._parking.get(window);
        const {pos, size} = G.lineAxis(parked.edge);
        const bounds = G.lineBounds(parked.edge, screenOf(parked.monitor), workAreaOf(parked.monitor));
        const end = bounds.start + bounds.length;
        const line = this._parking.lineOf(window);
        const index = line.indexOf(window);
        const places = new Map();
        const stack = (windows, from, room, forward) => {
            const sizes = windows.map(w => this._parking.get(w).shown[size]);
            const total = sizes.reduce((a, b) => a + b, 0);
            const gap = windows.length > 1 && total + G.arrangeGap * (windows.length - 1) > room
                ? (room - total) / (windows.length - 1)
                : G.arrangeGap;
            let edge = from;
            windows.forEach((w, i) => {
                const spot = this._parking.get(w).shown;
                let start = forward ? edge : edge - sizes[i];
                start = G.clamp(start, bounds.start, Math.max(bounds.start, end - sizes[i]));
                places.set(w, {...spot, [pos]: start});
                edge = forward ? start + sizes[i] + gap : start - gap;
            });
        };
        const before = rect[pos] - G.arrangeGap;
        const after = rect[pos] + rect[size] + G.arrangeGap;
        stack(line.slice(0, index).reverse(), before, before - bounds.start, false);
        stack(line.slice(index + 1), after, end - after, true);

        this._parking.setAside(window, null);
        for (const w of this._aside) {
            if (!places.has(w))
                this._parking.setAside(w, null);
        }
        this._aside = new Set(places.keys());
        for (const [w, place] of places)
            this._parking.setAside(w, place);
    }

    _clearAside() {
        for (const w of this._aside)
            this._parking.setAside(w, null);
        this._aside.clear();
    }

    _after(ms, callback) {
        return GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            callback();
            return GLib.SOURCE_REMOVE;
        });
    }

    _stopOpen() {
        if (this._openTimer)
            GLib.source_remove(this._openTimer);
        this._openTimer = 0;
    }

    _stopClose() {
        if (this._closeTimer)
            GLib.source_remove(this._closeTimer);
        this._closeTimer = 0;
    }
}
