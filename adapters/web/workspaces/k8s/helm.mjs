// Kubernetes (docs/k8s-design.md §3a): Helm's releases, read as k9s reads them, without the
// helm program. Helm 3 and 4 keep each revision of a release in a secret of its namespace
// (type helm.sh/release.v1, labels owner=helm, name, status, version), its `release` key
// the release as JSON, gzipped, base64 (and base64 again, as any secret's data). The table
// keeps only what its rows show (a release's values and manifest are read when opened).

import zlib from 'node:zlib';
import { toYaml, maskValues } from './kinds.mjs';

/** A release secret's release (Helm's JSON: name, namespace, version, info, chart, config, manifest), or null. */
export function decodeRelease(secret) {
  const data = secret?.data?.release;
  if (!data) return null;
  try {
    let b = Buffer.from(Buffer.from(data, 'base64').toString('latin1'), 'base64');
    if (b[0] === 0x1f && b[1] === 0x8b) b = zlib.gunzipSync(b);
    return JSON.parse(b.toString('utf8'));
  } catch {
    return null;
  }
}

/** A release secret as the table's rows want it: {metadata, release: {rev, status, chart, app, updated, description}}. */
export function releaseObject(secret) {
  const md = secret?.metadata || {};
  const L = md.labels || {};
  const rel = decodeRelease(secret);
  const meta = rel?.chart?.metadata || {};
  const at = (t) => (t ? Date.parse(t) : NaN);
  return {
    metadata: { uid: md.uid, name: rel?.name || L.name || md.name, namespace: md.namespace || '', creationTimestamp: md.creationTimestamp },
    release: {
      rev: Number(rel?.version ?? L.version) || 0,
      status: rel?.info?.status || L.status || 'unknown',
      chart: meta.name ? `${meta.name}-${meta.version || ''}` : '',
      app: meta.appVersion || '',
      updated: at(rel?.info?.last_deployed) || at(md.creationTimestamp) || 0,
      description: rel?.info?.description || '',
    },
  };
}

/** The secret of a release's revision. */
export const secretName = (name, rev) => `sh.helm.release.v1.${name}.v${rev}`;

/**
 * A release as text: `status` (as helm status: what it is, its notes), `values` (the values
 * set at install or upgrade, as helm get values; what looks like a secret hidden unless
 * `reveal`), `manifest` (what it applied, as helm get manifest).
 */
export function releaseText(rel, mode, { reveal = false } = {}) {
  if (!rel) return '(this revision could not be read)\n';
  if (mode === 'values') {
    const v = rel.config || {};
    return Object.keys(v).length ? toYaml(maskValues(v, reveal)) : '# no values set: the chart’s defaults\n';
  }
  if (mode === 'manifest') return String(rel.manifest || '').trimStart() || '# nothing\n';
  const i = rel.info || {};
  const m = rel.chart?.metadata || {};
  const lines = [
    `NAME: ${rel.name}`,
    `NAMESPACE: ${rel.namespace}`,
    `REVISION: ${rel.version}`,
    `STATUS: ${i.status || ''}`,
    `CHART: ${m.name || ''}-${m.version || ''}`,
    `APP VERSION: ${m.appVersion || ''}`,
    `FIRST DEPLOYED: ${i.first_deployed || ''}`,
    `LAST DEPLOYED: ${i.last_deployed || ''}`,
    `DESCRIPTION: ${i.description || ''}`,
  ];
  if (m.description) lines.push(`ABOUT THE CHART: ${m.description}`);
  if (i.notes) lines.push('', 'NOTES:', String(i.notes).trimEnd());
  return lines.join('\n') + '\n';
}
