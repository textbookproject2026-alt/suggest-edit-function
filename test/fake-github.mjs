/**
 * An in-memory GitHub for the author endpoints: real git object ids (blobs hash as
 * git hashes them), commits with parents, recursive trees, fast-forward-only ref
 * moves, issues with labels and events, pull requests with merges, and the App's
 * installation-token exchange. Enough for the endpoints to be exercised through their
 * shipped code paths with `fetch` replaced.
 */
import { createHash } from 'node:crypto';

const sha1 = (s) => createHash('sha1').update(s).digest('hex');
export const blobId = (buf) => createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
const json = (status, body) => ({ ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });

export function createFakeGitHub() {
  const repos = new Map();
  const state = { calls: [], tokenRequests: [], nextNumber: 100, clock: Date.parse('2026-09-28T10:00:00Z'), hooks: {}, users: new Map(), autoMerge: [], dispatches: [] };

  function repo(full) {
    const key = full.toLowerCase();
    if (!repos.has(key)) {
      repos.set(key, { full, refs: new Map(), commits: new Map(), trees: new Map(), blobs: new Map(), issues: new Map(), pulls: new Map(), labels: new Set() });
    }
    return repos.get(key);
  }

  const tick = () => new Date((state.clock += 60_000)).toISOString();

  function putBlob(r, buf) {
    const id = blobId(buf);
    r.blobs.set(id, buf);
    return id;
  }
  function putTree(r, files) {
    const id = sha1(`tree ${JSON.stringify([...files].sort())}`);
    r.trees.set(id, new Map(files));
    return id;
  }
  function putCommit(r, { tree, parents, message, author, committer }) {
    const date = tick();
    const c = { tree, parents, message, author: { date, ...(author ?? { name: 'someone', email: 'someone@example.invalid' }) }, committer: committer ?? author, date };
    const id = sha1(`commit ${JSON.stringify(c)} ${Math.random()}`);
    r.commits.set(id, c);
    return id;
  }

  /** Commit `files` ({ path: string|Buffer|null }) on `branch`, as `author`. */
  function commitFiles(full, branch, files, { message = 'change', author } = {}) {
    const r = repo(full);
    const parent = r.refs.get(branch);
    const base = parent ? new Map(r.trees.get(r.commits.get(parent).tree)) : new Map();
    for (const [path, content] of Object.entries(files)) {
      if (content === null) base.delete(path);
      else base.set(path, putBlob(r, Buffer.isBuffer(content) ? content : Buffer.from(content)));
    }
    const id = putCommit(r, { tree: putTree(r, base), parents: parent ? [parent] : [], message, author });
    r.refs.set(branch, id);
    return id;
  }

  function filesAt(r, commit) {
    return r.trees.get(r.commits.get(commit).tree);
  }
  function textAt(full, commit, path) {
    const r = repo(full);
    const id = filesAt(r, commit).get(path);
    return id ? r.blobs.get(id).toString('utf8') : undefined;
  }
  function ancestors(r, id) {
    const out = [];
    const seen = new Set();
    const queue = [id];
    while (queue.length) {
      const c = queue.shift();
      if (!c || seen.has(c)) continue;
      seen.add(c);
      out.push(c);
      queue.push(...(r.commits.get(c)?.parents ?? []));
    }
    return out;
  }

  function diff(r, a, b) {
    const A = a ? filesAt(r, a) : new Map();
    const B = filesAt(r, b);
    const files = [];
    for (const path of new Set([...A.keys(), ...B.keys()])) {
      if (A.get(path) === B.get(path)) continue;
      const before = A.has(path) ? r.blobs.get(A.get(path)).toString('utf8').split('\n') : [];
      const after = B.has(path) ? r.blobs.get(B.get(path)).toString('utf8').split('\n') : [];
      const patch = ['@@ -1 +1 @@', ...before.filter((l) => !after.includes(l)).map((l) => `-${l}`), ...after.filter((l) => !before.includes(l)).map((l) => `+${l}`)].join('\n');
      const added = after.filter((l) => !before.includes(l)).length;
      const removed = before.filter((l) => !after.includes(l)).length;
      files.push({ filename: path, status: !A.has(path) ? 'added' : !B.has(path) ? 'removed' : 'modified', additions: added, deletions: removed, changes: added + removed, patch });
    }
    return files;
  }
  const commitJson = (r, id) => {
    const c = r.commits.get(id);
    return { sha: id, html_url: `https://github.com/${r.full}/commit/${id}`, commit: { message: c.message, author: c.author }, author: c.author?.login ? { login: c.author.login } : null, parents: c.parents.map((sha) => ({ sha })) };
  };

  function addIssue(full, issue) {
    const r = repo(full);
    const number = state.nextNumber++;
    r.issues.set(number, { number, state: 'open', comments: [], events: [], created_at: tick(), html_url: `https://github.com/${r.full}/issues/${number}`, labels: [], ...issue });
    return number;
  }
  function addPull(full, { head, base, title, user = 'reader-bot[bot]', commits = [] }) {
    const r = repo(full);
    const number = state.nextNumber++;
    r.pulls.set(number, { number, state: 'open', title, user: { login: user }, head: { ref: head, sha: r.refs.get(head) }, base: { ref: base, repo: { full_name: r.full } },
      html_url: `https://github.com/${r.full}/pull/${number}`, created_at: tick(), mergeable: true, mergeable_state: 'clean', body: '', comments: [], prCommits: commits });
    return number;
  }

  /**
   * A proposal's mergeability as GitHub would see it, conservatively: false once the base
   * changed a file the proposal changes since it forked (or last took the base in).
   */
  function proposalMerges(r, p) {
    const base = r.refs.get(p.base.ref);
    const head = r.refs.get(p.head.ref);
    const onBase = new Set(ancestors(r, base));
    if (onBase.has(head)) return true;
    const fork = ancestors(r, head).find((id) => onBase.has(id));
    const mine = diff(r, fork, head).map((f) => f.filename);
    return mine.every((path) => filesAt(r, base).get(path) === filesAt(r, fork).get(path));
  }

  async function fetchImpl(url, opts = {}) {
    url = String(url);
    const method = opts.method ?? 'GET';
    const body = opts.body ? JSON.parse(opts.body) : undefined;
    state.calls.push({ method, url, body, auth: opts.headers?.Authorization });
    for (const [pattern, fn] of Object.entries(state.hooks)) {
      if (url.includes(pattern)) {
        const out = await fn({ method, url, body });
        if (out) return out;
      }
    }
    const u = new URL(url);
    let m;
    if ((m = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(u.pathname)) && method === 'POST') {
      state.tokenRequests.push(body);
      const [name] = body.repositories;
      const r = [...repos.values()].find((x) => x.full.split('/')[1] === name) ?? { full: `unknown/${name}` };
      return json(201, { token: `ghs_${name}`, expires_at: new Date(Date.now() + 3600_000).toISOString(), permissions: body.permissions, repositories: [{ full_name: r.full }] });
    }
    if ((m = /^\/users\/([^/]+)$/.exec(u.pathname)) && method === 'GET') {
      const user = state.users.get(decodeURIComponent(m[1]).toLowerCase());
      return user ? json(200, user) : json(404, { message: 'Not Found' });
    }
    if (u.pathname === '/graphql' && method === 'POST' && /c\d+: object\(oid: "[0-9a-f]{40}"\) \{ \.\.\. on Commit \{ f0: file\(path:/.test(body.query)) {
      // lib/publish-chapter.mjs carried: each commit's (and its first parent's) blob at the paths going.
      const r = repos.get(`${body.variables.owner}/${body.variables.name}`.toLowerCase());
      state.carriedQueries = (state.carriedQueries ?? 0) + 1;
      const paths = [];
      const first = /\{ \.\.\. on Commit \{ ((?:f\d+: file\(path: "(?:[^"\\]|\\.)*"\) \{ oid \} )+)parents/.exec(body.query)[1];
      for (const [, f, path] of first.matchAll(/(f\d+): file\(path: ("(?:[^"\\]|\\.)*")\)/g)) paths.push([f, JSON.parse(path)]);
      const at = (sha) => Object.fromEntries(paths.map(([f, path]) => [f, sha && filesAt(r, sha).get(path) ? { oid: filesAt(r, sha).get(path) } : null]));
      const repository = {};
      for (const [, alias, sha] of body.query.matchAll(/(c\d+): object\(oid: "([0-9a-f]{40})"\)/g)) {
        const parent = r?.commits.get(sha)?.parents?.[0];
        repository[alias] = r?.commits.has(sha) ? { ...at(sha), parents: { nodes: parent ? [at(parent)] : [] } } : null;
      }
      return json(200, { data: { repository } });
    }
    if (u.pathname === '/graphql' && method === 'POST' && /object\(oid: \$s\d+\)|compare\(headRef:/.test(body.query)) {
      // page-revision's branchesOf: which commits exist, then where they are.
      const r = repos.get(`${body.variables.owner}/${body.variables.name}`.toLowerCase());
      const v = body.variables;
      const repository = {};
      const prs = body.query.includes('associatedPullRequests');
      for (const [, alias, key] of body.query.matchAll(/(c\d+): object\(oid: \$(s\d+)\)/g)) {
        // state.assocPulls(sha): a commit's pull requests, [{ author: { __typename }, body }].
        repository[alias] = r?.commits.has(v[key])
          ? { oid: v[key], ...(prs ? { associatedPullRequests: { nodes: state.assocPulls?.(v[key]) ?? [] } } : {}) }
          : null;
      }
      // As GitHub: a compare against a commit it doesn't have fails the whole query.
      const compared = [...body.query.matchAll(/compare\(headRef: \$(h\d+)\)/g)].map(([, h]) => v[h]);
      if (compared.some((sha) => !r?.commits.has(sha))) return json(200, { data: null, errors: [{ message: 'Something went wrong while executing your query.' }] });
      for (const [, ralias, bkey, inner] of body.query.matchAll(/(r\d+): ref\(qualifiedName: \$(b\d+)\) \{((?: x\d+: compare\(headRef: \$h\d+\) \{ status \})+) \}/g)) {
        const head = r?.refs.get(v[bkey].replace(/^refs\/heads\//, ''));
        if (!head) { repository[ralias] = null; continue; }
        const history = new Set(ancestors(r, head));
        repository[ralias] = Object.fromEntries([...inner.matchAll(/(x\d+): compare\(headRef: \$(h\d+)\)/g)].map(([, c, h]) => {
          const sha = v[h];
          const status = sha === head ? 'IDENTICAL' : history.has(sha) ? 'BEHIND' : ancestors(r, sha).includes(head) ? 'AHEAD' : 'DIVERGED';
          return [c, { status }];
        }));
      }
      return json(200, { data: { repository } });
    }
    if (u.pathname === '/graphql' && method === 'POST' && body.query.includes('file(path: $path) { object { ... on Blob { text isBinary')) {
      // lib/review.mjs gather: the drafts' head and page, the open proposals with their commits, open suggestions.
      const r = repos.get(`${body.variables.owner}/${body.variables.name}`.toLowerCase());
      const v = body.variables;
      const head = r.refs.get(v.ref.replace(/^refs\/heads\//, ''));
      const id = head && filesAt(r, head).get(v.path);
      const user = (x) => ({ __typename: /\[bot\]$/.test(x?.login ?? '') ? 'Bot' : 'User', login: String(x?.login ?? '').replace(/\[bot\]$/, '') });
      const one = /one: pullRequest\(number: (\d+)\)/.exec(body.query)?.[1];
      const pulls = [...r.pulls.values()].filter((p) => (one ? p.number === Number(one) : p.state === 'open')).map((p) => {
        const tip = r.refs.get(p.head.ref) ?? p.head.sha;
        const base = r.refs.get(p.base.ref);
        const onBase = new Set(ancestors(r, base));
        const mine = ancestors(r, tip).filter((c) => !onBase.has(c)).reverse();
        return {
          number: p.number, title: p.title, body: p.body ?? '', url: p.html_url, headRefName: p.head.ref, headRefOid: tip,
          changedFiles: diff(r, ancestors(r, tip).find((c) => onBase.has(c)), tip).length, author: user(p.user), headRepository: { nameWithOwner: r.full },
          labels: { nodes: (p.labels ?? []).map((l) => ({ name: l.name ?? l })) },
          commits: { nodes: mine.map((c) => ({ commit: { oid: c, parents: { nodes: r.commits.get(c).parents.map((oid) => ({ oid })) } } })) },
        };
      });
      const issues = [...r.issues.values()].filter((i) => i.state === 'open' && (i.labels ?? []).some((l) => (l.name ?? l) === 'suggested-edit')).map((i) => ({
        number: i.number, title: i.title ?? '', body: i.body ?? '', createdAt: i.created_at, url: i.html_url, labels: { nodes: (i.labels ?? []).map((l) => ({ name: l.name ?? l })) } }));
      return json(200, { data: { repository: {
        ref: head ? { target: { oid: head, tree: { oid: r.commits.get(head).tree }, file: id ? { object: { text: r.blobs.get(id).toString('utf8'), isBinary: false } } : null } } : null,
        ...(one ? { one: pulls[0] ? { ...pulls[0], merged: Boolean(r.pulls.get(Number(one)).merged) } : null } : { pullRequests: { nodes: pulls }, issues: { nodes: issues } }) } } });
    }
    if (u.pathname === '/graphql' && method === 'POST' && body.query.includes('object(expression:')) {
      const r = repos.get(`${body.variables.owner}/${body.variables.name}`.toLowerCase());
      const repository = {};
      for (const [, alias, expr] of body.query.matchAll(/(\w+): object\(expression: ("[^"]+")\)/g)) {
        const [sha, path] = JSON.parse(expr).split(/:(.*)/s);
        const id = r.commits.has(sha) && filesAt(r, sha).get(path);
        repository[alias] = id ? { text: r.blobs.get(id).toString('utf8'), isBinary: false } : null;
      }
      return json(200, { data: { repository } });
    }
    if (u.pathname === '/graphql' && method === 'POST' && /(?:pullRequests|issues)\(states:|(?:issue|pullRequest)\(number:/.test(body.query)) {
      // History lists (page-revision openItems, lib/declined.mjs), from the REST data.
      const r = repos.get(`${body.variables.owner}/${body.variables.name}`.toLowerCase());
      const gqlUser = (x) => (x ? { __typename: x.type === 'Bot' ? 'Bot' : 'User', login: String(x.login).replace(/\[bot\]$/, '') } : null);
      const node = (x, pull) => ({
        number: x.number, url: x.html_url, title: x.title ?? '', body: x.body ?? '',
        createdAt: x.created_at ?? null, author: gqlUser(x.user ? { type: /\[bot\]$/.test(x.user.login) ? 'Bot' : 'User', ...x.user } : null), closedAt: x.closed_at ?? null, updatedAt: x.updated_at ?? x.closed_at ?? x.created_at ?? null,
        labels: { nodes: (x.labels ?? []).map((l) => ({ name: typeof l === 'string' ? l : l.name })) },
        ...(pull ? {
          headRefName: x.head?.ref ?? null, baseRefName: x.base?.ref ?? null, headRefOid: r?.refs.get(x.head?.ref) ?? x.head?.sha ?? null,
          state: x.merged ? 'MERGED' : x.state === 'open' ? 'OPEN' : 'CLOSED', merged: Boolean(x.merged),
          mergeable: ((x.head?.ref ?? '').startsWith('proposed-edits/') && !x.mergeableSet && x.state === 'open' && r?.refs.has(x.head.ref) && r.refs.has(x.base?.ref) ? proposalMerges(r, x) : x.mergeable !== false) ? 'MERGEABLE' : 'CONFLICTING',
          headRepository: { nameWithOwner: r?.full ?? null }, baseRepository: { nameWithOwner: x.base?.repo?.full_name ?? r?.full ?? null },
        } : { stateReason: x.state_reason ? x.state_reason.toUpperCase() : null }),
        timelineItems: { nodes: x.closed_by ? [{ actor: gqlUser(x.closed_by) }] : [] },
        comments: { nodes: (x.comments ?? []).map((text, k) => ({ databaseId: x.commentMeta?.[k]?.id ?? k + 1, author: gqlUser(x.commentMeta?.[k]?.user ?? { login: 'someone', type: 'User' }), body: text, createdAt: x.commentMeta?.[k]?.created_at ?? null })) },
      });
      const repository = {};
      const lists = /(?:(\w+): )?(pullRequests|issues)\(states: (OPEN|CLOSED)(?:, labels: \["([^"]+)"\])?(?:, baseRefName: "([^"]+)")?, first: (\d+), orderBy: \{ field: (CREATED_AT|UPDATED_AT), direction: DESC \}\)/g;
      for (const [, alias, field, st, label, base, first, by] of body.query.matchAll(lists)) {
        const pull = field === 'pullRequests';
        const all = [...(pull ? r.pulls : r.issues).values()]
          .filter((x) => x.state === st.toLowerCase() && !(pull && x.merged_at) && (!label || (x.labels ?? []).some((l) => (l.name ?? l) === label)) && (!base || x.base?.ref === base))
          .map((x) => node(x, pull));
        all.sort((a, b) => (by === 'CREATED_AT' ? b.number - a.number : String(b.updatedAt).localeCompare(String(a.updatedAt))));
        repository[alias ?? field] = { nodes: all.slice(0, Number(first)) };
      }
      for (const [, alias, kind, n] of body.query.matchAll(/(\w\d+): (issue|pullRequest)\(number: (\d+)\)/g)) {
        const x = (kind === 'pullRequest' ? r.pulls : r.issues).get(Number(n));
        repository[alias] = x ? node(x, kind === 'pullRequest') : null;
      }
      return json(200, { data: { repository } });
    }
    if (u.pathname === '/graphql' && method === 'POST' && body.query.includes('byteSize')) {
      // Blob sizes by oid (blobSizes, partsAndMain): p0, p1, … in the order asked; and main.
      const r = repos.get(`${body.variables.owner}/${body.variables.name}`.toLowerCase());
      const oids = [...body.query.matchAll(/(p\d+): object\(oid: "([0-9a-f]{40})"\)/g)];
      const repository = Object.fromEntries(oids.map(([, k, sha]) => [k, r?.blobs.has(sha) ? { byteSize: r.blobs.get(sha).length } : null]));
      if (body.query.includes('main: ref(')) {
        const head = r?.refs.get('main');
        repository.main = head ? { target: { oid: head, tree: { oid: r.commits.get(head).tree } } } : null;
      }
      return json(200, { data: { repository } });
    }
    if (u.pathname === '/graphql' && method === 'POST' && body.query.includes('isBinary isTruncated text')) {
      // Text blobs by oid (blobTexts).
      const r = repos.get(`${body.variables.owner}/${body.variables.name}`.toLowerCase());
      const repository = {};
      for (const [, k, sha] of body.query.matchAll(/(b\d+): object\(oid: "([0-9a-f]{40})"\)/g)) {
        const b = r?.blobs.get(sha);
        const binary = b ? b.includes(0) : false;
        repository[k] = b ? { isBinary: binary, isTruncated: false, text: binary ? null : b.toString('utf8') } : null;
      }
      return json(200, { data: { repository } });
    }
    if (u.pathname === '/graphql' && method === 'POST' && body.query.includes('history(first: 50) { nodes { message }')) {
      // A branch's last 50 commit messages (author-history: chapter publishes).
      const r = repos.get(`${body.variables.owner}/${body.variables.name}`.toLowerCase());
      const head = r?.refs.get(body.variables.ref.replace(/^refs\/heads\//, ''));
      const nodes = head ? ancestors(r, head).slice(0, 50).map((id) => ({ message: r.commits.get(id).message })) : [];
      return json(200, { data: { repository: { ref: head ? { target: { history: { nodes } } } : null } } });
    }
    if (u.pathname === '/graphql' && method === 'POST' && body.query.includes('ref(qualifiedName: $ref)')) {
      // A branch's head, its tree, and files or folders in it (headAndPaths, readImport).
      const r = repos.get(`${body.variables.owner}/${body.variables.name}`.toLowerCase());
      const v = body.variables;
      const head = r?.refs.get(v.ref.replace(/^refs\/heads\//, ''));
      if (!head) return json(200, { data: { repository: { ref: null } } });
      const files = filesAt(r, head);
      const target = { oid: head, tree: { oid: r.commits.get(head).tree } };
      const errors = [];
      for (const [, alias, raw] of body.query.matchAll(/(\w+): file\(path: (\$\w+|"[^"]+")\)/g)) {
        const path = raw.startsWith('$') ? v[raw.slice(1)] : JSON.parse(raw);
        if (files.has(path)) {
          const id = files.get(path);
          target[alias] = { oid: id, object: { oid: id, text: r.blobs.get(id).toString('utf8') } };
        } else {
          // A folder: a tree of what's under it, so GET /git/trees/<oid> lists it.
          const under = [...files].filter(([p]) => p.startsWith(`${path}/`)).map(([p, id]) => [p.slice(path.length + 1), id]);
          target[alias] = under.length ? { oid: putTree(r, under) } : null;
          // As GitHub: a path that isn't there is an error beside the null field.
          if (!under.length) errors.push({ type: 'NOT_FOUND', path: ['repository', 'ref', 'target', alias], message: `Could not resolve file for path '${path}'.` });
        }
      }
      return json(200, { data: { repository: { ref: { target } } }, ...(errors.length ? { errors } : {}) });
    }
    if (u.pathname === '/graphql' && method === 'POST') {
      // Only enablePullRequestAutoMerge: remember which pull request, and how.
      state.autoMerge.push(body.variables);
      return json(200, { data: { enablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: { mergeMethod: body.variables.method } } } } });
    }
    if (!(m = /^\/repos\/([^/]+\/[^/]+)(\/.*)?$/.exec(u.pathname))) throw new Error(`fake github: unexpected ${method} ${url}`);
    const r = repo(decodeURIComponent(m[1]));
    const rest = m[2] ?? '';
    const q = u.searchParams;

    if (rest === '/installation') return json(200, { id: 4242 });
    if (rest === '/dispatches' && method === 'POST') {
      state.dispatches.push({ repo: r.full, ...body });
      return { ok: true, status: 204, json: async () => null, text: async () => '' };
    }
    if ((m = /^\/contents\/(.+)$/.exec(rest)) && method === 'GET' && opts.headers?.Accept === 'application/vnd.github.raw') {
      const head = r.refs.get(q.get('ref') ?? '') ?? q.get('ref');
      const id = r.commits.has(head) ? filesAt(r, head).get(decodeURIComponent(m[1])) : undefined;
      return id ? new Response(r.blobs.get(id), { status: 200, headers: { 'content-type': 'application/vnd.github.raw; charset=utf-8' } }) : json(404, { message: 'Not Found' });
    }

    if ((m = /^\/branches\/(.+)$/.exec(rest)) && method === 'GET') {
      const sha = r.refs.get(decodeURIComponent(m[1]));
      return sha ? json(200, { name: decodeURIComponent(m[1]), commit: { sha, commit: { tree: { sha: r.commits.get(sha).tree } } } }) : json(404, { message: 'Branch not found' });
    }

    // --- git data
    if ((m = /^\/git\/ref\/heads\/(.+)$/.exec(rest)) && method === 'GET') {
      const sha = r.refs.get(decodeURIComponent(m[1]));
      return sha ? json(200, { object: { sha } }) : json(404, { message: 'Not Found' });
    }
    if (rest === '/git/refs' && method === 'POST') {
      const name = body.ref.replace(/^refs\/heads\//, '');
      if (r.refs.has(name)) return json(422, { message: 'Reference already exists' });
      r.refs.set(name, body.sha);
      return json(201, { ref: body.ref, object: { sha: body.sha } });
    }
    if ((m = /^\/git\/refs\/heads\/(.+)$/.exec(rest)) && method === 'PATCH') {
      const name = decodeURIComponent(m[1]);
      const current = r.refs.get(name);
      if (!body.force && current && !ancestors(r, body.sha).includes(current)) return json(422, { message: 'Update is not a fast forward' });
      r.refs.set(name, body.sha);
      // As GitHub: an open pull request whose head is now in its base is marked merged.
      const now = new Set(ancestors(r, body.sha));
      for (const p of r.pulls.values()) {
        if (p.state === 'open' && p.base.ref === name && now.has(r.refs.get(p.head.ref) ?? p.head.sha)) Object.assign(p, { merged: true, merged_at: tick(), state: 'closed' });
      }
      return json(200, { object: { sha: body.sha } });
    }
    if ((m = /^\/git\/refs\/heads\/(.+)$/.exec(rest)) && method === 'DELETE') {
      r.refs.delete(decodeURIComponent(m[1]));
      return { ok: true, status: 204, json: async () => null, text: async () => '' };
    }
    if ((m = /^\/git\/commits\/([0-9a-f]{40})$/.exec(rest)) && method === 'GET') {
      const c = r.commits.get(m[1]);
      return c ? json(200, { sha: m[1], tree: { sha: c.tree }, parents: c.parents.map((sha) => ({ sha })), message: c.message }) : json(404, {});
    }
    if (rest === '/git/commits' && method === 'POST') {
      const id = putCommit(r, { tree: body.tree, parents: body.parents, message: body.message, author: body.author, committer: body.committer });
      return json(201, { sha: id });
    }
    if ((m = /^\/git\/trees\/([0-9a-f]{40})$/.exec(rest)) && method === 'GET') {
      const t = r.trees.get(m[1]);
      if (!t) return json(404, {});
      return json(200, { sha: m[1], truncated: false, tree: [...t].map(([path, sha]) => ({ path, sha, type: 'blob', size: r.blobs.get(sha).length })) });
    }
    if (rest === '/git/trees' && method === 'POST') {
      const files = body.base_tree ? new Map(r.trees.get(body.base_tree)) : new Map();
      for (const e of body.tree) {
        if (e.sha === null) {
          if (!files.has(e.path)) return json(422, { message: `path ${e.path} not in tree` });
          files.delete(e.path);
        } else if (typeof e.content === 'string') {
          files.set(e.path, putBlob(r, Buffer.from(e.content, 'utf8'))); // inline text, as GitHub
        } else {
          if (!r.blobs.has(e.sha)) return json(422, { message: 'blob not found' });
          files.set(e.path, e.sha);
        }
      }
      return json(201, { sha: putTree(r, files) });
    }
    if (rest === '/git/blobs' && method === 'POST') {
      return json(201, { sha: putBlob(r, Buffer.from(body.content, body.encoding === 'base64' ? 'base64' : 'utf8')) });
    }
    if ((m = /^\/git\/blobs\/([0-9a-f]{40})$/.exec(rest)) && method === 'GET') {
      const b = r.blobs.get(m[1]);
      if (b && opts.headers?.Accept === 'application/vnd.github.raw') return new Response(b, { status: 200, headers: { 'content-type': 'application/vnd.github.raw; charset=utf-8' } });
      return b ? json(200, { encoding: 'base64', content: b.toString('base64').replace(/.{60}/g, '$&\n') }) : json(404, {});
    }

    // --- history
    if (rest === '/commits' && method === 'GET') {
      const start = r.refs.get(q.get('sha')) ?? q.get('sha');
      const path = q.get('path');
      const since = q.get('since');
      const out = [];
      for (const id of ancestors(r, start)) {
        const c = r.commits.get(id);
        const parent = c.parents[0];
        if (path && filesAt(r, id).get(path) === (parent ? filesAt(r, parent).get(path) : undefined)) continue;
        if (since && c.date < since) continue;
        out.push(commitJson(r, id));
      }
      const per = Number(q.get('per_page') ?? 30);
      const page = Number(q.get('page') ?? 1);
      return json(200, out.slice((page - 1) * per, page * per));
    }
    if ((m = /^\/commits\/([0-9a-f]{40})$/.exec(rest)) && method === 'GET') {
      const c = r.commits.get(m[1]);
      if (!c) return json(404, { message: 'Not Found' });
      const parent = c.parents[0];
      return json(200, { ...commitJson(r, m[1]), parents: c.parents.map((sha) => ({ sha })), files: parent ? diff(r, parent, m[1]) : [] });
    }
    if ((m = /^\/compare\/(.+)\.\.\.(.+)$/.exec(rest))) {
      const [a, b] = [decodeURIComponent(m[1]), decodeURIComponent(m[2])].map((x) => r.refs.get(x) ?? x);
      if (!r.commits.has(a) || !r.commits.has(b)) return json(404, { message: 'Not Found' });
      const behind = new Set(ancestors(r, a));
      const commits = ancestors(r, b).filter((id) => !behind.has(id)).reverse();
      const ahead = new Set(ancestors(r, b));
      const behindBy = ancestors(r, a).filter((id) => !ahead.has(id)).length;
      const mergeBase = ancestors(r, a).find((id) => ahead.has(id)) ?? null;
      return json(200, { base_commit: { sha: a, commit: { tree: { sha: r.commits.get(a).tree } } }, merge_base_commit: mergeBase && { sha: mergeBase }, ahead_by: commits.length, behind_by: behindBy, status: behindBy ? (commits.length ? 'diverged' : 'behind') : commits.length ? 'ahead' : 'identical', commits: commits.map((id) => commitJson(r, id)), files: diff(r, a, b) });
    }

    // --- issues
    if (rest === '/issues' && method === 'GET') {
      const want = q.get('labels');
      const list = [...r.issues.values()].filter((i) => i.state === q.get('state') && (!want || i.labels.some((l) => l.name === want))).reverse();
      return json(200, list);
    }
    if ((m = /^\/issues\/(\d+)$/.exec(rest))) {
      const i = r.issues.get(Number(m[1])) ?? r.pulls.get(Number(m[1]));
      if (!i) return json(404, {});
      if (method === 'PATCH') Object.assign(i, body);
      return json(200, i);
    }
    // Comments: their text in `comments` (what tests read), the rest alongside in `commentMeta`.
    const commentObj = (i, k) => ({ body: i.comments[k], id: i.commentMeta?.[k]?.id ?? k + 1, user: i.commentMeta?.[k]?.user ?? { login: 'someone', type: 'User' }, created_at: i.commentMeta?.[k]?.created_at ?? null, issue_url: `https://api.github.com/repos/${r.full}/issues/${i.number}` });
    if ((m = /^\/issues\/(\d+)\/comments$/.exec(rest)) && method === 'GET') {
      const i = r.issues.get(Number(m[1])) ?? r.pulls.get(Number(m[1]));
      return json(200, (i?.comments ?? []).map((_, k) => commentObj(i, k)));
    }
    if ((m = /^\/issues\/(\d+)\/comments$/.exec(rest)) && method === 'POST') {
      const i = r.issues.get(Number(m[1])) ?? r.pulls.get(Number(m[1]));
      if (i.locked) return json(403, { message: 'Unable to create comment because issue is locked.' });
      i.comments.push(body.body);
      const id = (state.nextCommentId = (state.nextCommentId ?? 5000) + 1);
      (i.commentMeta ??= [])[i.comments.length - 1] = { id, user: { login: 'textbook-suggest-edit[bot]', type: 'Bot' }, created_at: tick() };
      return json(201, { id });
    }
    if ((m = /^\/issues\/comments\/(\d+)$/.exec(rest))) {
      const id = Number(m[1]);
      for (const i of [...r.issues.values(), ...r.pulls.values()]) {
        const k = (i.commentMeta ?? []).findIndex((c) => c?.id === id);
        if (k < 0) continue;
        if (method === 'DELETE') {
          i.comments.splice(k, 1);
          i.commentMeta.splice(k, 1);
          return json(204, null);
        }
        return json(200, commentObj(i, k));
      }
      return json(404, {});
    }
    if ((m = /^\/issues\/(\d+)\/lock$/.exec(rest))) {
      const i = r.issues.get(Number(m[1])) ?? r.pulls.get(Number(m[1]));
      i.locked = method === 'PUT';
      return json(204, null);
    }
    if ((m = /^\/issues\/(\d+)\/events$/.exec(rest))) return json(200, r.issues.get(Number(m[1]))?.events ?? []);
    // Labels on a pull request (it is an issue too).
    if ((m = /^\/issues\/(\d+)\/labels$/.exec(rest)) && method === 'POST' && r.pulls.has(Number(m[1]))) {
      const p = r.pulls.get(Number(m[1]));
      p.labels = [...new Set([...(p.labels ?? []).map((l) => l.name ?? l), ...body.labels])].map((name) => ({ name }));
      return json(200, p.labels);
    }
    if ((m = /^\/issues\/(\d+)\/labels\/(.+)$/.exec(rest)) && method === 'DELETE' && r.pulls.has(Number(m[1]))) {
      const p = r.pulls.get(Number(m[1]));
      const had = (p.labels ?? []).length;
      p.labels = (p.labels ?? []).filter((l) => (l.name ?? l) !== decodeURIComponent(m[2]));
      return p.labels.length < had ? json(200, p.labels) : json(404, { message: 'Label does not exist' });
    }
    if ((m = /^\/issues\/(\d+)\/labels$/.exec(rest)) && method === 'POST') {
      const i = r.issues.get(Number(m[1]));
      for (const name of body.labels) {
        if (!i.labels.some((l) => l.name === name)) i.labels.push({ name });
        i.events.push({ event: 'labeled', label: { name }, created_at: tick() });
      }
      return json(200, i.labels);
    }
    if ((m = /^\/issues\/(\d+)\/labels\/(.+)$/.exec(rest)) && method === 'DELETE') {
      const i = r.issues.get(Number(m[1]));
      const name = decodeURIComponent(m[2]);
      if (!i.labels.some((l) => l.name === name)) return json(404, {});
      i.labels = i.labels.filter((l) => l.name !== name);
      return json(200, i.labels);
    }
    if ((m = /^\/labels\/(.+)$/.exec(rest)) && method === 'GET') return r.labels.has(decodeURIComponent(m[1])) ? json(200, {}) : json(404, {});
    if (rest === '/labels' && method === 'POST') { r.labels.add(body.name); return json(201, {}); }

    // --- pulls
    if (rest === '/pulls' && method === 'GET') {
      const head = q.get('head');
      const list = [...r.pulls.values()].filter((p) => (q.get('state') === 'all' || p.state === 'open')
        && (!q.get('base') || p.base.ref === q.get('base'))
        && (!head || `${r.full.split('/')[0]}:${p.head.ref}` === head)).reverse();
      for (const p of list) if (r.refs.has(p.head.ref)) p.head.sha = r.refs.get(p.head.ref);
      return json(200, list);
    }
    if (rest === '/pulls' && method === 'POST') {
      const number = addPull(r.full, { head: body.head, base: body.base, title: body.title, user: 'textbook-suggest-edit[bot]' });
      r.pulls.get(number).body = body.body;
      r.pulls.get(number).node_id = `PR_${number}`;
      return json(201, r.pulls.get(number));
    }
    if ((m = /^\/pulls\/(\d+)$/.exec(rest))) {
      const p = r.pulls.get(Number(m[1]));
      if (!p) return json(404, {});
      if (p.state === 'open' && r.refs.has(p.head.ref)) p.head.sha = r.refs.get(p.head.ref); // as GitHub: where the branch is now
      if (p.state === 'open' && p.head.ref.startsWith('proposed-edits/') && !p.mergeableSet) p.mergeable = proposalMerges(r, p);
      if (method === 'PATCH') Object.assign(p, body);
      return json(200, p);
    }
    if ((m = /^\/pulls\/(\d+)\/files$/.exec(rest))) {
      const p = r.pulls.get(Number(m[1]));
      return json(200, diff(r, r.refs.get(p.base.ref), r.refs.get(p.head.ref)));
    }
    if ((m = /^\/pulls\/(\d+)\/commits$/.exec(rest))) {
      // Given ones (authors only), or as GitHub: the branch's commits not on the base, oldest first.
      const p = r.pulls.get(Number(m[1]));
      if (p.prCommits.length) return json(200, p.prCommits);
      const onBase = new Set(ancestors(r, r.refs.get(p.base.ref)));
      const mine = ancestors(r, r.refs.get(p.head.ref)).filter((id) => !onBase.has(id)).reverse();
      return json(200, mine.map((id) => ({ ...commitJson(r, id), parents: r.commits.get(id).parents.map((sha) => ({ sha })) })));
    }
    if ((m = /^\/pulls\/(\d+)\/merge$/.exec(rest)) && method === 'PUT') {
      const p = r.pulls.get(Number(m[1]));
      const baseHead = r.refs.get(p.base.ref);
      const headSha = r.refs.get(p.head.ref);
      // `mergeable: false` (a conflict) holds until the drafts are merged into the branch.
      const mergeable = p.head.ref.startsWith('proposed-edits/') && !p.mergeableSet ? proposalMerges(r, p) : p.mergeable;
      if (!mergeable && !ancestors(r, headSha).includes(baseHead)) return json(405, { message: 'Pull Request is not mergeable' });
      if (body.sha && body.sha !== headSha) return json(409, { message: 'Head branch was modified. Review and try the merge again.' });
      const tree = r.commits.get(headSha).tree;
      const parents = body.merge_method === 'merge' ? [baseHead, headSha] : [baseHead];
      const id = putCommit(r, { tree, parents, message: `${body.commit_title}\n\n${body.commit_message ?? ''}`, author: { name: 'textbook-suggest-edit[bot]', email: 'bot@example.invalid' } });
      r.refs.set(p.base.ref, id);
      p.state = 'closed';
      p.merged = true;
      p.merge_commit_sha = id;
      p.merged_at = tick();
      p.mergeBody = body;
      return json(200, { merged: true, sha: id });
    }
    throw new Error(`fake github: unexpected ${method} ${url}`);
  }

  return { state, repo, commitFiles, textAt, addIssue, addPull, fetch: fetchImpl, filesAt: (full, c) => filesAt(repo(full), c) };
}
