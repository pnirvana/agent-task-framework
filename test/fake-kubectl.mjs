#!/usr/bin/env node
// A fake kubectl (and helm: rollback, uninstall) for the Kubernetes workspace's tests (no cluster needed). It plays the
// scenario in $FAKE_K8S/scenario.json (read again on every call, so a test can change it),
// and logs every call's arguments to $FAKE_K8S/log.jsonl.
//
// scenario: {
//   config: the `config view -o json` answer,
//   resources: [discovery entries],
//   signin: {code, until}: every call first "signs in": kubelogin's device-code message on
//     stderr, then waits until the file `until` (in $FAKE_K8S) exists,
//   fail: {match: a regex on the arguments, stderr, code}: a call that fails,
//   lists: {path: {rv, items}},             get --raw <path> (no watch)
//   objects: {path: object},               get --raw <path to one object>
//   watches: {path: [[step, …], …]},       get --raw <path>?watch=1…: the n-th watch of a path
//     plays the n-th script: {ev: {type, object}}, {sleep: ms}, {stderr, exit}, {hold: true}
//   describe: text, cani: {"verb resource": "yes" | "no"}
// }

import fs from 'node:fs';
import path from 'node:path';

const dir = process.env.FAKE_K8S;
const args = process.argv.slice(2);
fs.appendFileSync(path.join(dir, 'log.jsonl'), JSON.stringify(args) + '\n');
const sc = JSON.parse(fs.readFileSync(path.join(dir, 'scenario.json'), 'utf8'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rest = args.filter((a) => !a.startsWith('--context=') && !a.startsWith('--kube-context=') && !a.startsWith('--kubeconfig=') && a !== '--request-timeout=0');

async function main() {
  if (sc.signin && rest[0] !== 'config') {
    const f = path.join(dir, sc.signin.until);
    if (!fs.existsSync(f)) {
      process.stderr.write(`To sign in, use a web browser to open the page https://microsoft.com/devicelogin and enter the code ${sc.signin.code} to authenticate.\n`);
      while (!fs.existsSync(f)) await sleep(50);
    }
  }
  for (const f of sc.fail || []) {
    if (new RegExp(f.match).test(rest.join(' '))) {
      process.stderr.write(f.stderr + '\n');
      process.exit(f.code ?? 1);
    }
  }
  const [cmd, ...more] = rest;
  if (cmd === 'config') return out(sc.config);
  if (cmd === 'api-resources' && more.includes('wide')) return process.stdout.write(sc.wide || '');
  if (cmd === 'api-resources') return out({ kind: 'APIResourceList', resources: sc.resources });
  if (cmd === 'describe') return process.stdout.write(sc.describe || `Name: ${more[1]}\n`);
  if (cmd === 'auth') return process.stdout.write(`${sc.cani?.[`${more[1]} ${more[2]}`] || 'yes'}\n`);
  if (['delete', 'scale', 'rollout', 'rollback', 'uninstall'].includes(cmd)) return process.stdout.write(`${more.join(' ')}: done\n`);
  if (cmd === 'get' && more[0] === '--raw') {
    const [p, q = ''] = more[1].split('?');
    const query = new URLSearchParams(q);
    if (query.get('watch') === '1') {
      const counter = path.join(dir, `watch-${Buffer.from(p).toString('hex')}`);
      const n = Number(fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8') : 0);
      fs.writeFileSync(counter, String(n + 1));
      const script = (sc.watches?.[p] || [])[n] || [{ hold: true }];
      for (const st of script) {
        if (st.ev) process.stdout.write(JSON.stringify(st.ev) + '\n');
        else if (st.sleep) await sleep(st.sleep);
        else if (st.stderr != null) {
          process.stderr.write(st.stderr + '\n');
          process.exit(st.exit ?? 1);
        } else if (st.hold) await new Promise(() => {}); // until killed
      }
      return;
    }
    if (sc.objects?.[p]) return out(sc.objects[p]);
    const l = sc.lists?.[p];
    if (!l) {
      process.stderr.write(`Error from server (NotFound): the server could not find the requested resource (${p})\n`);
      process.exit(1);
    }
    const sel = query.get('labelSelector');
    const items = sel ? l.items.filter((o) => sel.split(',').every((kv) => o.metadata?.labels?.[kv.split('=')[0]] === kv.split('=')[1])) : l.items;
    return out({ kind: 'List', metadata: { resourceVersion: l.rv }, items });
  }
  process.stderr.write(`fake kubectl: no answer for ${rest.join(' ')}\n`);
  process.exit(1);
}
const out = (o) => process.stdout.write(JSON.stringify(o));
main();
