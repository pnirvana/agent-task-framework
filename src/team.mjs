// Team mode (docs/team-plans.md, Team mode): one ATF, solo or with a team. Off (the default),
// ATF is what it was for one person: no plan is shared, joined or synced, nothing connects to
// a database or scans for secrets, and atf-web shows nothing of teams. On: shared plans sync
// through the team's Postgres or a shared folder.
//
// [team] enabled = true in your config (~/.config/atf/config.toml; atf team on / off,
// atf-web: Settings › Yours › Team); ATF_TEAM=1 / 0 over it (tests, a one-off).
import { userConfigDir } from './config.mjs';
import { readConfigFile } from './toml.mjs';

/** [team] in your config. */
export function teamSettings() {
  try {
    return readConfigFile(userConfigDir()).data?.team ?? {};
  } catch {
    return {};
  }
}

/** Is team mode on? */
export function teamEnabled() {
  const env = process.env.ATF_TEAM;
  if (env != null && env !== '') return /^(1|true|on|yes)$/i.test(env.trim());
  return teamSettings().enabled === true;
}

/** What is said where team mode is off and something of it was asked for. */
export const TEAM_OFF = 'team mode is off: plans are not shared, joined or synced (atf team on, or atf-web: Settings › Yours › Team)';

/** Throws TEAM_OFF unless team mode is on. */
export function needTeam(what = '') {
  if (!teamEnabled()) throw Object.assign(new Error(what ? `${what}: ${TEAM_OFF}` : TEAM_OFF), { status: 409, teamOff: true });
}
