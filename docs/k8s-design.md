# Kubernetes: a workspace for clusters in atf-web

Status: agreed and built 2026-12-09 (decisions below), on the `k8s-workspace` branch
(`adapters/web/workspaces/k8s/`).

A workspace (`docs/workspaces-design.md`) for looking at and acting on Kubernetes clusters,
the way k9s does: live tables of resources, keyboard first, drilling down from a deployment
to its pods to a container's logs or a shell in it. Logs and shells are terminals of
atf-web's session daemon, so they can move to Shells or the terminal panel. Everything goes
through atf-web's server, which runs `kubectl` with the user's kubeconfig: no second port,
no other host, so it works through the one SSH tunnel.

## 1. What it looks like

```
┌ top bar: [Cockpit] [Files] [Shells] [Kubernetes] · search · Needs you · focus · ⚙ ─────┐
│ rail │ rancher-desktop ▾ › atf-k8s-test ▾ › Deployments › api › Pods (3)    ● live   │
│      │ /api▏                                                       3 of 41 · by name │
│      │  NAME                    READY  STATUS            RESTARTS  AGE   NODE         │
│      │▸ api-7d9c5b6f4-x2kqp     2/2    Running           0         3h    lima-rd      │
│      │  api-7d9c5b6f4-q8wzn     1/2    CrashLoopBackOff  14        3h    lima-rd      │
│      │  api-7d9c5b6f4-mm2rt     0/2    Terminating       0         3h    lima-rd      │
│      │                                                                                │
│      │ ⏎ containers · d describe · y yaml · l logs · s shell · e edit · ⌃d delete · ? │
│      ├ terminal panel (the frame's: coordinators, agents, shells) ───────────────────┤
└──────┴────────────────────────────────────────────────────────────────────────────────┘
```

- **The trail** (top line): context › namespace › what you drilled through › the kind shown,
  with its count. Context and namespace are menus; each step of the trail is a link back
  to it (as `esc` goes back one step). On the right: the watch's state (`● live`,
  `◌ reconnecting`, `✕ forbidden: …`).
- **The command line** (second line) appears on `:` (a kind: `:pods`, `:deploy kube-system`)
  or `/` (a filter), as in k9s; otherwise it shows the active filter and the sort.
- **The table**: one row per resource, its colours from the theme (red: failing, yellow:
  pending or not ready, dimmed: terminating or completed). `--mono` (JetBrains Mono)
  throughout.
- **The hints** (bottom line): the keys that work on this kind, `?` for all of them.
- **Other views** take the table's place and `esc` comes back: describe, YAML, logs, a shell
  (§4). The frame stays as it is: the terminal panel at the bottom, the details, Needs you.
  The workspace is not `"terminals": true`: the panel stays, so a coordinator can still be
  answered from here.
- **The tab's badge**: the pods failing in the current context and namespace (§5a).

## 2. Browsing

- **Contexts** from the kubeconfig (`:ctx`, or the trail's menu). Switching a context in
  atf-web **never changes the kubeconfig** (k9s does: it sets the current context): every
  call names its context (`--context`), so the user's other terminals are not affected.
  Settings can limit which contexts are listed (§7).
- **Several contexts at once: tabs.** A switch (the trail's menu, `:ctx`) changes the
  context of the tab shown, as k9s does; a context open in another tab goes to that tab.
  `:tab <context>`, `+` above the trail, or the context menu's "In a new tab…" opens one in
  a tab of its own (one tab per context); the tabs show once there are two. Each keeps its
  own views as left (drilled down, the cursor, a logs terminal, a shell) and signs in on
  its own, once (a kubelogin context's code shows in its tab); a hidden tab's table stops
  being polled and catches up when shown (its watch lives on a minute on the server). `{`
  / `}` the previous / next tab (the frame has alt+1…9), `:close` or `×` or a middle click
  closes one. Each tab shows its failing pods; the workspace's badge adds them up. The tabs
  are kept per user. **Side by side**: the context menu's "In a window of its own…" opens a
  browser window on one context (`/?ws=k8s&ctx=<name>`, the same address and sign-in): it
  shows that context alone and keeps no tabs (the main window's stay as they were).
- **Namespaces**: `:ns` lists them (a live table; `⏎` picks one), the trail's menu, `0`
  for all namespaces, `1`…`9` the last ones used (as k9s' favourites). Kept per context.
- **Kinds**: everything `kubectl api-resources` lists for the context (CRDs too), by name,
  plural, short name or alias: `:po`, `:pods`, `:deploy`, `:sts`, `:svc`, `:ing`, `:cm`,
  `:sec`, `:job`, `:cj`, `:ev`, `:no`, `:pv`, `:pvc`, `:crd`, `:certificates.cert-manager.io`.
  `:` completes as you type, the word after it too (Tab, ↑ ↓, ⏎ takes the one picked): a
  kind's namespace (`:deploy kube-⇥`; the recent ones first, `-A`; the namespaces' names
  when the role may list them, else the recent ones and any name typed), a context (`:ctx`,
  `:tab`). `:ns <name>` goes into that namespace (as k9s), with the kind shown before (pods
  after the namespaces' list). A kind the user may not list or watch says so in the table.
- **Columns per kind** for the usual kinds, as k9s shows them (pods: ready, status,
  restarts, age, IP, node; deployments: ready, up-to-date, available, age; services: type,
  cluster IP, external IP, ports; nodes: status, roles, version, CPU / memory capacity;
  events: last seen, type, reason, object, message; …). Any other kind: name, namespace,
  age, and a CRD's own printer columns (`additionalPrinterColumns`).
- **Filter** (`/`): text matched in the row (case ignored), `/!text` the rows without it,
  `/-l app=api` a label selector (sent to the cluster, not filtered on the page). `esc`
  clears it.
- **Sort**: click a column's header, or `shift` + its marked letter (`N` name, `A` age,
  `S` status, `R` restarts, as k9s); again: reversed. Default: by name (events: newest first).
- **Widths** (not in k9s): drag a header's right edge; a double click on it fits the content
  again. Per kind (and view: a release's history has its own), for every context and tab,
  kept per user (§7). The last column takes the spare width and has no edge. What does not
  fit ends in `…` and shows whole on hover.

### Live, and nothing jumps

- A table is a **watch**, not a poll: rows are added, changed and removed as the cluster
  says (§6). A changed cell flashes once, quietly.
- **A row keeps its place.** Its key is its uid, not its index: a change of status does not
  move it, even when sorted by status, until you sort again or leave and come back. New
  rows go to their sorted place, and the table keeps the row at its top where it is on
  screen (what you read does not slide down). The cursor stays on its resource.
- **A deleted row** stays a moment, dimmed and struck through, then goes; the cursor moves
  to its neighbour only then.
- **Ages** count on the page (from the creation time), not by asking the server again.
- No redraw while a mouse button is held or a menu is open (`atf.pressing()`, as the API
  asks): changes wait for it and are applied after.

## 3. Drilling down

`⏎` goes into a resource; `esc` comes back to the table you were in, its cursor, filter
and scroll as you left them.

| From | `⏎` shows | how |
|---|---|---|
| a context | its namespaces' pods (the context becomes the current one) | |
| a namespace | its pods | |
| deployment, statefulset, daemonset, replicaset, job | its pods | the selector (`spec.selector`) |
| cronjob | its jobs | owner (`ownerReferences`) |
| service | the pods it selects | `spec.selector` |
| node | the pods on it | field selector `spec.nodeName` |
| pod | its containers (init containers too): image, ready, state, restarts, ports | the pod's own spec and status |
| container | its logs (§4) | |
| a Helm release (§3a) | its history: a row per revision | its secrets, label `name=<release>` |
| configmap, secret, anything else | describe | |

### 3a. Helm releases

`:helm` (also `:hm`, `:charts`, `:releases`, as k9s) lists the Helm releases, as
`helm list` does: one row per release, its newest revision (namespace, name, revision,
status, chart, app version, updated). A failed release is red (and failing), a pending
one yellow. They are not a kind of the API: Helm 3 and 4 keep each revision in a secret of
the release's namespace (type `helm.sh/release.v1`, labels `owner=helm`, `name`, `status`,
`version`; the release itself JSON, gzipped, base64). k9s reads them with Helm's Go library;
atf-web reads the same secrets with kubectl, and decodes them on the server
(`helm.mjs`). So:

- **Live, as any table:** the secrets are listed and watched (`labelSelector=owner=helm`);
  an upgrade shows as it goes (pending-upgrade, then deployed, the one before superseded).
  The rows keep only what they show; values and manifests are read when opened.
- **A role that may list secrets** is needed (helm needs the same); without, the table
  says so.
- **`⏎` the history**: a row per revision, newest first, with its description ("Upgrade
  complete", "Rollback to 1", why it failed).
- **`d` status** (as `helm status`: the dates, the description, the chart's notes), **`v`
  values** (the values set at install or upgrade, as `helm get values`; what looks like a
  secret, by its key: password, secret, token, key, credential, cert, auth, is hidden, `x`
  shows it), **`m` manifest** (as `helm get manifest`). From the releases' table: the newest
  revision; from the history: that revision.
- **Changing a release is helm's** (it runs the chart's hooks, keeps the history): **`r`
  roll back** (the releases' table: to the revision before; the history: to the one under
  the cursor) and **`ctrl+d` uninstall** (the marked releases, or the one under the cursor)
  run `helm rollback` / `helm uninstall` with `--kube-context` (Settings › Kubernetes ›
  helm). Asked first as any change (§5), refused in read-only contexts; offered when the
  role may change secrets there.
- **Not here:** install and upgrade (they need a chart and values: a terminal's work),
  releases kept in ConfigMaps (`HELM_DRIVER=configmap`), Helm 2.
- **Asking** (`a`) about a release sends its status, never its values.

## 4. Describe, YAML, logs, shells, edit

- **`d` describe**: `kubectl describe`, in the area, refreshed when the resource changes
  (it is watched). **`y` YAML**: `kubectl get -o yaml`, coloured (the cockpit's code
  viewer), `managedFields` folded away (`m` shows them). Both: `/` searches, `c` copies,
  `a` asks about it (§5).
- **Secrets** show their keys, values hidden: `x` in a secret's YAML or describe shows them
  decoded (as k9s' `x`), until you leave it.
- **`l` logs** (a pod, a container, or a deployment, statefulset, daemonset or job: all
  its pods, prefixed with pod and container): **a terminal** running
  `kubectl logs -f --tail=<log_tail> …` in a session of atf-web's session daemon, shown in
  the area. Its header has: the container (a menu; "all containers"), previous (`p` from
  the table: the container's last run, after a crash), timestamps. A change starts the
  session again with the new options. It always follows; scrolling up holds the view (the
  terminal's own scrollback), as does selecting.
- **`s` shell** (pods, containers; on a deployment, statefulset, replicaset `s` scales,
  as in k9s): `kubectl exec -it … -- sh -c '… exec bash || exec sh'` in a session, in the
  area, in the container picked (asked when the pod has several; the last one picked
  first). Not a destructive action, but not in read-only contexts (§7).
- **`e` edit** (asks first, §5): `kubectl edit` in a session, in the area: the user's
  `$KUBE_EDITOR` / `$EDITOR`, in a terminal; saving applies it, the table shows the change.
- **These terminals are atf-web's sessions**, started by K8s' server part
  (`atf.sessions.start`), shown in the area with `atf.terminal(id, el)`. So:
  - they are listed in the terminal panel under Shells ("k8s · logs api-…/app"), and
    keep running when you switch away or close the browser;
  - the header's **→ Shells** shows the terminal in Shells (then it is a terminal like
    any other there: split beside your shells, moved into a space), **→ panel** in the
    terminal panel;
  - `esc` in a logs terminal goes back (a logs terminal takes no typing). In a shell,
    keys go to the shell (`esc` included: vim needs it); `ctrl+]` leaves it, as everywhere
    in atf-web, and then `esc` goes back.
  - **Lifetimes:** a logs session ends when you leave its view, unless you moved it to
    Shells or the panel (then it is yours, closed there). A shell keeps running when you go
    back: `s` on the same container shows it again; it ends when you exit it, or with ×.
    An edit ends when the editor closes.

## 5. Acting, and asking first

| Key | On | Does |
|---|---|---|
| `ctrl+d` | anything | delete (marked rows: all of them); kill (no grace period) is a checkbox in its question, since `ctrl+k` is the frame's search |
| `s` | deployment, statefulset, replicaset | scale (asks the number; on a pod `s` is its shell, as in k9s) |
| `r` | deployment, statefulset, daemonset | rollout restart |
| `e` | anything | edit (§4) |
| `space` | a row | mark it (for delete), as k9s |

- **Every one asks first**, in a dialog that says what and where: the kind, the names, the
  namespace and the **context** (coloured as in the trail), and the command it will run.
  `⏎` does not confirm by default; the focus starts on Cancel.
- **Contexts that deserve care** (§7, `confirm_name`, default `*prod*`): the dialog asks
  to type the resource's name (or the count, for several).
- **What you may not do is not offered.** For the kind and namespace shown the server asks
  the cluster what you are allowed (`kubectl auth can-i <verb> <kind>`, each answer kept 5
  minutes: the API's own access review, right with webhook authorizers such as Azure RBAC
  on AKS, where a rules list (`can-i --list`) is incomplete); actions your role does not
  allow (often all of them, on the critical clusters) are dimmed in the hints and the
  menus, saying "not allowed in <context>", instead of failing after the question.
- **Read-only contexts** (§7): delete, scale, restart, edit and shell are not offered
  (hidden from the hints, refused by the server too).
- What happened shows as a toast and in the table (the row goes, the replicas change).
  An error (forbidden, not found) shows kubectl's own words.
- No port-forward in this version: a forwarded port listens on the devpod, which the user
  reaches only through the one tunnel port. (Later, maybe: HTTP of a forwarded port
  proxied by atf-web, under its sign-in.)

### 5a. The badge: failing pods

The tab carries the number of **failing pods** in the current context and namespace (all
namespaces when `0` is picked), kept up to date by a pods watch of its own while the badge
is on (the same watch the pods table uses when it is shown: one, not two). Failing: phase
`Failed`, or a container waiting with an error (`CrashLoopBackOff`, `ImagePullBackOff`,
`ErrImagePull`, `CreateContainerConfigError`, `CreateContainerError`, `RunContainerError`),
or terminated with an error and not restarted. Completed pods (jobs) do not count, nor
pods being deleted. The tab's tooltip says where it counts ("3 failing pods in
rancher-desktop › atf-k8s-test"). `:pods` then `/failing` lists them (a filter word of its
own). Setting `badge` (§7): `failing` (default) or `off`.

### Ties to ATF

- **`a` ask a coordinator** about what is shown, as Files asks about a line: a box under
  the trail, and the message carries the context: the resource (`pod atf-k8s-test/api-…,
  context rancher-desktop`), with its row, or the lines marked in describe / YAML / logs (a
  selection; otherwise its status and last warning events). **The workspace belongs to no
  plan, and a context to none**: the box lists the open plans and their coordinators to
  choose from (Tab / shift+Tab, or a click), starting on the frame's plan in view (`F`), or
  the one picked last while the page is open (never kept, never tied to a context). A plan
  whose coordinator does not run says so, with "Open its place" to start one. Through
  `atf.askCoordinator(text, {plan})`.
- **`t` to a task**: the same excerpt (the selection, or the resource's status and events)
  as a note on a task, picked from a list (the focused plan's tasks first): `atf.act(key,
  task, 'note', …)`, so its agent and coordinator see it. Notes are what a human can add to
  a task today; a real attachment is an open point (below).
- **The search (⌘K)** finds kinds (`pods`, `deploy`), namespaces, contexts and the names in
  the tables being watched, and opens them here.
- **No guessing links to plans.** A resource is not shown as belonging to a plan unless a
  plan records it (nothing does yet; later: an artifact an agent reports, e.g.
  `k8s://context/namespace/kind/name`, would mark the resource and link to its task).

## 6. How it works

```
page (client.mjs)                     atf-web server (server.mjs)              cluster
  table ── GET rows?…&since=rev ──▶  watches.mjs: one watch per          ──▶ kubectl get --raw
          (held until a change,        (context, namespace, kind, selector)     (via kube.mjs)
           ≤ 25 s: long poll)          shared by every page asking; rows
        ◀── {rev, upsert, remove} ──   computed by kinds.mjs; stopped 60 s
                                       after nobody asked
  logs / shell ── POST logs|shell ─▶  atf.sessions.start(argv from kube.mjs) ─▶ kubectl logs/exec
  atf.terminal(id, el) ◀═══ the session daemon's terminal (as every terminal) ═══
```

- **`kube.mjs`: the one module that talks to the cluster.** Everything else asks it:
  `contexts()`, `resources(ctx)` (discovery, kept 10 min), `list`, `watch`, `get`,
  `describe`, `remove`, `scale`, `restart`, and the `argv` for logs, exec and edit (built
  from checked names, never from text the page sends). Today it runs `kubectl` with
  `--context` (and `--kubeconfig` when set). A Kubernetes-hosted atf-web later changes
  only this module: in a pod, kubectl uses its service account by itself (one context,
  "in-cluster"); several users, each their own kubeconfig (`KUBECONFIG` per `atf.user()`).
- **Why kubectl, not a client library:** kubeconfigs use exec plugins and OIDC helpers
  (cloud logins); kubectl already handles all of them, and is there wherever the user has a
  kubeconfig. A JavaScript client would need its own auth for each, for no gain here.
- **A watch, done properly with kubectl:** the API's own list and watch through `kubectl
  get --raw` (kubectl still does the sign-in): `GET /api/v1/namespaces/<ns>/pods` lists them
  with the list's `resourceVersion` (`kubectl get -o json` does not give one), then
  `…?watch=1&resourceVersion=<it>&allowWatchBookmarks=true` streams what changes from there,
  line by line. When the API server ends the watch (its timeout), a new watch goes on from
  the last version seen (bookmarks keep it fresh); when that version is too old (410 Gone),
  a new list, applied as a difference (what is the same is not sent again). Errors: started
  again after a short wait growing up to 30 s; the table says `◌ reconnecting` only when it
  takes long. This is the informer pattern client libraries use, with two kubectl processes.
- **Rows, not objects, go to the page**: `kinds.mjs` turns an object into the row's cells
  and its state (ok / warn / err / dim), on the server; full objects stay there (a pod list
  of a big cluster is large). Changes are gathered for 200 ms and sent as one answer (a
  rollout of 50 pods is not 500 answers).
- **Long poll through `atf.fetch`**: the page asks `rows?…&since=<rev>`; the server answers
  at once with what changed since then, or holds the answer until something does (up to
  25 s). It works within the workspace API as it is, through the tunnel, without a stream
  of its own. (If the frame later gets a stream for workspaces, the same answers go over it.)
- **Limits**: at most 8 watches at once per server (the tables shown in some page and the
  ones you came back from, newest kept); more stop the oldest unused.

### 6a. Signing in: AKS and kubelogin (and other exec plugins)

AKS clusters with Entra ID sign-in have a kubeconfig whose user runs **kubelogin**
(`exec: kubelogin get-token --login <mode> …`, after `az aks get-credentials` and
`kubelogin convert-kubeconfig -l <mode>`). kubectl runs it on every call; it hands back a
token it keeps (`~/.kube/cache/kubelogin/`) until it expires. This must work, through the
one tunnel, with atf-web running kubectl in the background (no terminal of its own):

- **The login modes on a devpod:** `azurecli` (kubelogin takes the token from `az`, after
  one `az login --use-device-code`: the most comfortable), `devicecode` (a code to enter
  in any browser, the laptop's), and the ones without a person (`spn`, `msi`,
  `workloadidentity`: the last two are what a Kubernetes-hosted atf-web will use).
  `interactive` opens a browser **on the devpod**, which nobody sees: the workspace says
  so and names the fix (`kubelogin convert-kubeconfig -l azurecli`, or `devicecode`).
- **One sign-in per context, before any watch.** Opening a context, `kube.mjs` first makes
  one call (the discovery, `api-resources`) and starts the tables' watches only once it
  succeeded, so eight watches do not start eight device-code logins at once. A watch that
  ends with "Unauthorized" (the token expired) does the same before it starts again.
- **A device code is shown in the page.** kubelogin writes it on stderr ("To sign in, use
  a web browser to open the page https://microsoft.com/devicelogin and enter the code
  ABCD-1234 …") and waits. `kube.mjs` reads kubectl's stderr while it runs; the trail shows
  a bar: **Sign in to <context>: open microsoft.com/devicelogin, code `ABCD-1234`** (the
  link opens on the laptop; the code copies on click). Once signed in, kubelogin's waiting
  call succeeds, the bar goes and the tables fill.
- **Anything else the plugin needs** (`az login` expired: "run az login"; another plugin
  that asks something): the bar says what kubectl said and offers **Sign in in a
  terminal**: a session in the area running `az login --use-device-code` (for `azurecli`)
  or `kubectl --context <ctx> auth whoami` (any other plugin: what it asks, it asks there,
  and you answer). When it ends, the context is tried again. The same works for other
  clouds' plugins (`gke-gcloud-auth-plugin`, `kubectl oidc-login`): nothing is AKS-only
  except the device-code message it recognises.
- **kubelogin and az must be found** by the kubectl atf-web runs: atf-web passes its own
  environment (PATH, HOME, `AZURE_*`, `KUBECACHEDIR`). "executable kubelogin not found"
  shows with the hint to add its folder in the setting `path` (§7).
- Logs, shells and edits (sessions) run kubectl too, with the same kubeconfig: they use
  the cached token; if one asks to sign in, it asks in its own terminal, where you see it.
- Tested with the fake `kubectl` (§10): a call that prints a device code on stderr and
  waits until the test "signs in"; "Unauthorized" in the middle of a watch; a plugin not
  found. No AKS cluster is needed for the tests; trying it on a real AKS cluster is for
  the user, at work.

### What the API needs (small, added)

- **`atf.sessions.start` without a project**: today it requires a project `root`. A
  K8s session belongs to no project: `root: null` runs it in the home folder (as
  `atf.newShell` already takes an empty root). Documented in `docs/workspaces.md`.
- Nothing else: `atf.terminal`, `atf.onKey`, `atf.askCoordinator`, `atf.act`,
  `atf.showTerminal`, `atf.switchTo`, `atf.fetch`, `atf.key`, `atf.command` exist.

## 7. Settings, and what is kept

**Settings** (`[web.workspaces.k8s]`, in the settings dialog, applied at once; a change
redraws only what it changes: the hints, the context menu, never the table under the
cursor or an open menu):

| Key | Default | |
|---|---|---|
| `kubectl` | `kubectl` | the program (a path, if not on PATH) |
| `helm` | `helm` | the program that rolls back and uninstalls Helm releases (§3a; listing them needs no helm) |
| `kubeconfig` | (empty: kubectl's own, `$KUBECONFIG` or `~/.kube/config`) | |
| `contexts` | `*` | the contexts listed: names or globs, separated by spaces |
| `read_only` | (none) | contexts where nothing is changed: globs |
| `confirm_name` | `*prod*` | contexts where a destructive action asks to type the name |
| `path` | (none) | folders added to PATH for kubectl, helm and their plugins (kubelogin, az), if atf-web's PATH lacks them |
| `log_tail` | `200` | lines of log shown at first |
| `badge` | `failing` | the tab's badge: failing pods (§5a), or `off` |

**Kept per user on the server** (`atf.stateDir()/<user>.json`, as Shells keeps its layout):
the tabs and the one shown, the last context, per context the namespace and the recent ones,
the kind shown, the columns' widths (per kind, the 60 sized last) (a page sends only what it keeps: merged on the server). So the
laptop and the desktop come back to the same place (and which container a shell went into,
per workload). Never kept: secrets' values, rows.

## 8. Keys

In the table (it has the keyboard: it takes these keys itself, so the frame's
`d`, `s`, `r`, `a`, … mean K8s' here, as Files takes `a` in its file view):

| Key | | Key | |
|---|---|---|---|
| `:` | a kind, context (`:ctx`), namespace (`:ns`) | `d` | describe |
| `/` | filter | `y` | YAML |
| `j` `k`, arrows, `pgup` `pgdn`, `home` `end` | move | `l` / `p` | logs / previous logs |
| `⏎` | drill down (§3) | `s` | shell |
| `esc` | back (a filter first) | `e` | edit (asks first) |
| `0`, `1`…`9` | all namespaces, a recent one | `ctrl+d` | delete (asks first) |
| `space` | mark | `s` / `r` | scale (workloads) / restart (asks first) |
| `shift`+letter | sort by that column | `a` / `t` | ask a coordinator (a plan chosen) / to a task |
| `?` | all of K8s' keys | `c` | copy the name |
| `[` / `]` | back / forward through what was shown, as k9s | `{` / `}` | the previous / next tab |
| `:tab <ctx>` | a context in a new tab | `:close` | close the tab |
| `:helm` | Helm releases (§3a): `⏎` history, `d` status, `v` values, `m` manifest | `r` / `ctrl+d` | roll back / uninstall a release (helm; asks first) |

**`esc` goes up, `[ ]` go back and forth.** Each tab keeps a history of what it showed (as
k9s' `[` `]`): opening a kind, a namespace, drilling down each add a place, with the trail it
had (drilled tables and all), each table's filter and cursor; `[` goes to the one before, `]`
to the next, as left. Opening something after going back drops what was ahead (as a
browser). 50 places per tab, while the page is open; a new context in the tab starts again.

Outside the table, the frame's keys work as everywhere (`n`, `F`, `g`, `⌘K`, …). The mouse:
click a row (the cursor), double click (drill down), right click (its actions, the same as
the keys), the trail, the headers (sort; their right edge: the width), the hints (each one is a button).

## 9. Files

```
adapters/web/workspaces/k8s/
  workspace.json   title "Kubernetes", icon ☸, api 1, search, settings (§7)
  client.mjs       the views, keys, mouse; the trail, the command line
  table.mjs        the live table: rows by uid, applied in place, sort, filter, cursor
  kinds.mjs        per kind: columns, row state, aliases, how to drill down (pure: page and server)
  server.mjs       routes: contexts, resources, rows (long poll), describe, yaml, delete,
                   scale, restart, logs, shell, edit, state
  watches.mjs      list + watch, shared, revisions, restarts
  helm.mjs         Helm releases: their secrets decoded (rows, status, values, manifest)
  kube.mjs         the cluster: kubectl (the one module to change for in-cluster)
  k8s.css
```

## 10. Building it, and testing

1. `kube.mjs`, `kinds.mjs`, `watches.mjs` with tests: a **fake `kubectl`** on PATH (a node
   script answering `config view`, `api-resources`, `get --raw` lists, scripted watch
   streams, `describe`, and logging the commands it got), no cluster needed. Tests: rows per
   kind; list + watch (events during the list, a watch that ends and is started again, a
   deletion); every command carries `--context`; names that are not Kubernetes names are
   refused; read-only contexts refuse changes.
2. `server.mjs` routes, the long poll; `atf.sessions.start` with `root: null`.
3. The page: the table, the trail and command line, describe / YAML, keys and mouse.
4. Logs, shell, edit as sessions; → Shells, → panel.
5. Asking, notes to tasks, the search, the badge; the sign-in bar (§6a).
6. Docs: `adapters/web/README.md`, `docs/workspaces.md` (the sessions change).
7. **On a real cluster** (`npm run test:k8s`, not part of `npm test`: it needs a running
   cluster and skips without one): the local cluster, context `rancher-desktop` (k3s;
   minikube or kind work the same, given their context's name), in a namespace of its own
   (`atf-k8s-test`, made for it and deleted after). It checks what the fake cannot: real
   watches (a deployment scaled, a pod deleted, the rows change in place), drilling by
   selector, logs and exec sessions, a rollout restart, `auth can-i` with a role that may
   only read.
   **Sign-in, on the real cluster too:** a kubeconfig of the test's own (a copy, never the
   user's) whose user is an exec plugin written for the test: it prints a kubelogin-style
   device-code message on stderr, waits until the test "signs in", then hands kubectl a
   real token (a service account's, `kubectl create token`). So the whole path (kubectl
   runs the plugin, the bar shows the code, the tables fill after) runs against a real API
   server; only Microsoft's side is not there. Run in a separate atf-web on its own port,
   config, state and session daemon socket, with herdr off.

## Decided (2026-12-09)

- Logs and shells take the area, full size, as in k9s (`esc` back), with → Shells and
  → panel.
- Switching context in atf-web leaves the kubeconfig alone.
- Several contexts at once: tabs in the workspace (one per context) and a window of its own
  per context; no split inside one page.
- `[` `]` as in k9s: back and forward through what was shown (`esc` stays "up the trail").
- One poller id per page for the shown table (a new table's poll answers the old one at once),
  and the tabs' badges ask every 5 s without waiting: long polls left waiting would take the
  browser's 6 connections to the server.
- The workspace and its contexts belong to no plan: `a` asks the coordinator of a plan chosen
  in the box.
- Excerpts go to a task as a note, for now.
- No port-forward.
- Helm releases (`:helm`) read from their secrets with kubectl, live; helm only to roll back
  and uninstall.
- The tab has a badge: failing pods (§5a).
- AKS with kubelogin must work (§6a). kubectl on the Mac was upgraded (1.37, Homebrew) for
  trying things; the design needs nothing newer than what AKS supports.
- Safety defaults: `confirm_name = *prod*`, `read_only` = none (the critical clusters
  give no write access anyway; the workspace offers only what the cluster allows, §5).
- Tested on a real local cluster too, besides the fake `kubectl` (§10).
