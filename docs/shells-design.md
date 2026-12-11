# Shells: a workspace for terminals in atf-web

Status: agreed 2026-12-09 (the open points decided, below); built on the
`shells-workspace` branch.

The cockpit shows one terminal at a time, across the bottom. **Shells** is a workspace
(`docs/workspaces-design.md`) where terminals have the whole area, arranged as in herdr:
**spaces**, each with **tabs**, each tab split into **panes**, one terminal per pane. The
agents' terminals are there from the start, in a space of their own that cannot be closed;
yours come after it. The workspace can open in a browser window of its own.

## 1. What it looks like

```
┌ top bar: [Cockpit] [Files] [Shells] · search · Needs you · focus · ⚙ ─────────────────┐
│ spaces   │ [Refunds ●] [Search index] [Shells] [New plans]                      ⧉ │
│ ◉ Agents │┌ Refunds › Coordinator · pi · working ─┐┌ T4 Idempotency · pi · idle ───┐│
│   Work   ││                                       ││                               ││
│   Ops    ││                                       │├ T5 Tests · pi · working ──────┤│
│ +        ││                                       ││                               ││
│          │└───────────────────────────────────────┘└───────────────────────────────┘│
└──────────┴──────────────────────────────────────────────────────────────────────────┘
```

- **Spaces** (left, narrow, can be folded to icons): **Agents** first, always; then yours,
  in your order. herdr calls them workspaces; here they are spaces, so the word workspace
  keeps meaning a tab of atf-web.
- **Tabs** along the top of the space; `⧉` opens Shells in its own window (§6).
- **Panes**: each has a one-line header saying whose terminal it is, as the terminal
  panel's title does (plan › Coordinator, plan › task · agent, Shell · folder · what runs
  in it), its state dot, and on hover its buttons (split, zoom, close). The pane with the
  keyboard has the accent line along its top, like Files' focused parts.
- **The terminal panel at the bottom stays** in every other workspace (the cockpit,
  Files, …), shown or hidden as you leave it in each (the rail's terminal button,
  `ctrl+\``). **Shells has none**: it is all terminals. Its rail has no terminal button,
  `ctrl+\`` does nothing there, and what would show a terminal in the panel (Needs you ›
  Terminal, `g`, the search) shows it in Shells instead, in the pane that has it (§5).

## 2. The Agents space: the cockpit's terminals, laid out for you

Made from what the cockpit's terminal panel lists, and kept up to date with it; you do not
manage it (`webui-design.md` §12c: managing tabs is work the human should not have).

- **A tab per plan** with live terminals, in the cockpit's order (what needs you first):
  its coordinator, its agents, the shells opened in its project from the cockpit. The tab
  carries the plan's colour, the coordinator's state dot, and a mark when the plan needs you.
- **Then** a tab **New plans** (coordinators talking a new plan through, when there are
  any) and a tab **Shells**: the shells of no plan, and every shell not placed in a tab
  of yours (so no shell is ever out of sight).
- **Or one tab for all of them** (`agents_tabs = one`): every plan's terminals side by
  side, grouped by plan. Switched live in the space (the `⊟` / `⊞` button in its tab row,
  or prefix `t`) and in Settings: the same setting, changed at once in both places.
- **Laid out automatically:** the coordinator on the left (half the width), the others
  stacked on the right; past four, the right side becomes a grid. Below a minimum size
  (about 60 × 10 cells) the rest are listed in a strip at the bottom of the tab; a click
  swaps one into the smallest pane. An agent that starts gets a pane; one that ends loses
  it (its pane stays a moment, greyed, saying it ended).
- **What you can change:** the split between coordinator and the rest (dragged, kept per
  plan), zoom a pane (whole tab), the focus (`F` in the frame: only the focused plan's tab).
  You cannot close an agent's pane (that is not how an agent ends); a shell's pane has ×.
- herdr's panes (agents that run in herdr) show as they do in the panel: mirrored at
  herdr's size, scrolling.

## 3. Your spaces, tabs and panes

- **New space** (named, e.g. "Work"), **new tab**, **split** a pane right or down: each
  new pane opens a new shell. Its folder: the focused pane's (as herdr's `follow`), else
  home; a menu on `+` offers a project's folder too.
- **A pane can show any terminal**, an agent's too ("Show here…" on an empty pane, or
  drag a terminal from the Agents space). One terminal shows in one pane per window: shown
  elsewhere, the other pane says where, with "show here".
- **Closing a pane ends its shell** (asked first when a command runs in it, as the
  cockpit asks). A pane showing an agent only stops showing it. Closing a tab or a space
  closes its panes the same way, after one question listing what still runs.
- **A shell that exits closes its pane** (as in herdr): the last pane of a tab closes the
  tab, the last tab of a space closes the space. The same for an agent shown in a pane of
  yours once it ends, and for a terminal not listed any more for a few seconds (the session
  daemon restarted). In the Agents space an exited shell's pane goes too.
- Rename a space or tab (double click, or the keys); reorder by dragging.
- **Rearranging panes.** Drag a pane by its header: onto another pane's edge (it goes on
  that side), its middle (the two change places, across tabs too), a tab (beside
  everything in it; held over a tab a moment, the tab opens, to drop on a pane there), a
  space (a new tab there), `+` (a tab of its own), New space, or Agents (out of your
  spaces: nothing ends, it shows in the Agents space again). An Agents terminal dragged
  into your spaces goes there the same way. Keys: prefix `shift+H J K L` changes places
  with the neighbour on that side, `{` `}` with the previous / next pane, `m` a list of
  where to move it (every tab, a new tab in a space, a new space, Agents); the pane's menu
  has it too ("Move to…").
- Your shells are ordinary shells (`role: 'shell'`, `POST /api/shell`): the cockpit's
  terminal panel lists them too, the supervisor leaves them alone, and they keep running
  when no browser is open, as every terminal of the session daemon does.

## 4. Keys (keyboard first, as herdr)

A **prefix key**, then one key, as in herdr. Default `ctrl+b` (herdr's and tmux's
default); a setting (§7). The prefix works inside a terminal (the terminal does not get
it; pressed twice, it does) and outside one. A small mark in the tab row shows that the
prefix is waiting; `esc` cancels.

| after the prefix | does | herdr |
|---|---|---|
| `c` | new tab | same |
| `v` / `-` | split: a new pane right / below | same |
| `x` | close the pane | same |
| `z` | zoom the pane (again: back) | same |
| `h` `j` `k` `l`, arrows | the pane left / below / above / right | same |
| `tab` / `shift+tab` | next / previous pane | same |
| `n` / `p`, `1`…`9` | next / previous tab, tab by number | same |
| `shift+n` | new space | same |
| `w` | spaces: pick one (a list you type into) | same |
| `shift+t`, `shift+w` | rename the tab, the space | same |
| `r` | resize mode: `h j k l` move the split, `esc` ends | same |
| `shift+H J K L` | change places with the pane left / below / above / right | — |
| `{` / `}` | change places with the previous / next pane | — |
| `m` | move the pane: to a tab, a new tab, a new space, Agents (§3) | — |
| `a` | the Agents space | — |
| `t` | Agents space: a tab per plan / one tab (§2) | — |
| `o` | Shells in its own window / back (§6) | — |
| `?` | these keys | same |

The prefix is one for the page: the cockpit's terminal panel (in the other workspaces
too) takes it as well, with `z` making the panel taller over the panels above it, or
back (its ⤢; a hidden panel is shown taller). A mark in the panel's header shows the
prefix waiting. The helpers are the frame's (`public/keys.js`).

Without the prefix: `ctrl+]` leaves the terminal (as now: the page has the keys); then
the frame's keys work as everywhere. Mouse: click a pane to give it the keys, drag the
borders, the tab and space lists are clickable, a right click on a pane's header has its
menu (split, zoom, close, move to a new tab, move to…, show another terminal here); a pane
dragged by its header moves (§3).

## 5. How it fits into atf-web

Shells is built in (`adapters/web/workspaces/shells/`), and uses the workspace API only. That
API cannot yet put a terminal into a workspace's area: it gains (API 1, added, nothing
changed):

| Call | Does |
|---|---|
| `atf.terminals()` | the terminals the panel lists, grouped as it groups them |
| `atf.terminal(id, el, {focus, soft})` | shows terminal `id` in element `el` (moved there from wherever it showed in this window); `soft`: not taken from where it is on screen now; `atf.terminal(null, el)` empties `el` |
| `atf.terminalElsewhere(id, el)`, `atf.focusTerminal(id)` | where it is; the keys to it |
| `atf.newShell(root, dir, {show: false})` | the shell's `{id}`, without showing it in the panel |
| `atf.closeShell(id, {ask})` | ends a shell (asks first when a command runs, as the panel's ×) |
| `atf.onKey(fn)` | every key while the workspace is shown (in its terminals, on the page), before anything else: `fn` returns `true` to take it (the prefix) |
| `atf.window()`, `atf.openWindow()` | this page is the workspace's own window; open one (§6) |
| `atf.setSetting(key, value)`, `atf.on('shown', fn)` | the live switch of §2; switched to |
| server: `atf.user()`, `atf.stateDir()` | where the layout is kept (§7) |

The full reference: [`docs/workspaces.md`](workspaces.md#terminals-in-your-area).

- **Manifest:** `"terminals": true` says the workspace shows terminals itself: the frame
  has no terminal panel in it, and `showTerminal` calls the workspace's exported
  `showTerminal(atf, id)` (as `openFile` works for files) instead of the panel.
- **One terminal element per window**, as now (`terms.js`: a session has one xterm in a
  page, moved between hosts): a terminal shown in Shells and then in the panel (after
  switching to the cockpit) moves back and forth; it is not drawn twice nor attached twice.
- Two windows (the cockpit and Shells in its own window) each attach a terminal they show;
  the daemon already allows several viewers, and the one you last typed in sets the size.

## 6. In its own window

- `⧉` (or prefix `o`) opens `/?ws=shells&window=shells` in a **popup window**: no tabs,
  bookmarks or toolbar, the size of the window it comes from. The same address, the same
  sign-in cookie, so it works through the one SSH tunnel port. No second port, no other
  host. A browser keeps a thin read-only address line on any window a page opens (it
  shows which site it is: no page can remove it).
- **Without any bars:** install atf-web as an app (the browser's "Install" in its address
  bar or menu; Chrome, Edge). Its windows then have no browser bars, a window it opens is
  an app window too, and the app's menu (right click on its icon in the dock or taskbar)
  has **Shells**, which opens Shells in its own window directly (the manifest's shortcut).
- That page is atf-web's own page with only Shells in it: the top bar stays (the search,
  Needs you with its slide-in, the focus, settings; the title says "· Shells"), without the
  workspace tabs, the rail and the terminal panel. Going to another workspace from it (the
  search) opens atf-web's main window. It reads the same state as the cockpit (it is the
  same code), so it keeps working when the cockpit's tab is closed.
- **While it is open**, the cockpit's Shells tab says so ("Shells are open in their own
  window"), with "Show it" and "Bring back here". The two pages talk over a
  `BroadcastChannel` (same origin): the window says it is there every few seconds; gone
  (closed, crashed), the tab shows Shells again. Bringing it back closes the window.
- A browser that blocks the new window: a message with the link to open by hand.

## 7. What is kept where

- **The layout** (your spaces, tabs, the splits and their sizes, which terminal each pane
  shows, the Agents space's splits per plan): on the server, per user, by Shells'
  `server.mjs` (`GET layout`, `POST layout`) in `$XDG_STATE_HOME/atf/web/ws/shells/<user>.json`.
  Not in the browser: it is your shells' arrangement, the same from the laptop and the
  desktop, and per user, so a hosted atf-web with several users keeps one each. Each save
  carries the version it changed; a save on an older version (another window changed it
  meanwhile) is refused, and that window takes the newer layout and applies its change
  again. Windows of one browser also tell each other at once (the `BroadcastChannel`).
- A pane whose terminal ended closes (§3). A shell in no pane of yours shows in the Agents
  space's Shells tab.
- **Per browser** (`localStorage`, `atf.layout.shells.*`, reset by "Reset the layout"):
  only the spaces list folded or not.
- **Settings** (`[web.workspaces.shells]`, in the settings dialog, applied at once):
  `new_pane_folder` (`follow` the focused
  pane, or `home`), `agents_tabs` (`plan`: a tab per plan; `one`: one tab), also switched
  live in the space (§2).

## 8. Building it

1. The frame: the API calls and the `terminals` manifest field (§5); `terms.js` takes a key
   hook; the window mode (`window=shells`: the frame's parts hidden).
2. `layout.mjs`: the layout as data (spaces › tabs › a tree of splits › panes) and pure
   functions on it (split, close, focus a neighbour, resize, the Agents space from the
   terminal list), used by the page and tested in node.
3. `client.mjs` + `shells.css`: drawing it, keys, mouse; `server.mjs`: the layout store.
4. The window: the `BroadcastChannel`, the cockpit's stub.
5. Docs: `docs/workspaces.md` (the new calls, `terminals`), `adapters/web/README.md`.
6. Tests: the layout functions; the layout store (versions, a refused stale save, one file
   per user); the new API calls and the panel hidden in Shells, in a test atf-web of its own
   (its own port, config, state and session daemon; herdr off).

## Decided (2026-12-09)

- Inside Shells they are **spaces**.
- The prefix stays `ctrl+b` (herdr's default), changeable in Settings (`[web] prefix`, one
  for the page since Files' panes and the terminal panel use it too; before, Shells' own
  `prefix`, still read while `[web] prefix` is not set).
- The Agents space: a tab per plan or one tab, switchable live and in Settings.
- Panes rearranged by dragging and by keys (added 2026-12-09). Spaces per worktree: later.
- The bottom terminal panel stays in the other workspaces, shown or hidden per workspace;
  Shells has none (`"terminals": true` takes it away).
