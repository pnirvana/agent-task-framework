// The template workspace's server part (optional): routes under /api/ws/<name>/<route>,
// behind atf-web's sign-in. It runs in atf-web, with your rights: check every path.
import fs from 'node:fs';

export default function routes(atf) {
  return {
    /** GET top?root: the entries at the top of a known project's folder. */
    'GET top': ({ root }) => {
      const { dir } = atf.project(root); // throws for a project atf-web does not know
      const { token } = atf.settings(root); // secrets resolved here (env:, file:), never sent on
      return { entries: fs.readdirSync(dir).filter((n) => !n.startsWith('.')).sort(), token: !!token };
    },
  };
}
