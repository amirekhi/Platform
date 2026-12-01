/**
 * Consistency check for the view builder (FixtureDataSource.getScopeView).
 *
 * It walks through the app the way a person does, opening nodes in place and expanding them in
 * every kind of view (the landscape, inside a node, focus on a node), in random orders and
 * depths, and after every step it checks the promises the interface makes:
 *
 *  - a node that shows an expand count adds something when it is expanded, and one that shows
 *    none adds nothing (so there are no dead chips and no hidden expansions);
 *  - a node that offers "open in place" shows its contents inside it when opened, and one that
 *    does not offer it changes nothing when opened;
 *  - the view is well formed: no duplicate nodes, no node in a missing box, no relation with a
 *    missing end.
 *
 * Run it after any change to how views are built, and after changing the data:
 *
 *   npx tsx scripts/check-scope-view.ts          (default seed)
 *   npx tsx scripts/check-scope-view.ts 42       (another seed)
 *
 * It exits with a failure code and prints the exact state that broke, so it can run in CI.
 * It assumes the "@/..." path alias points at src/, as in tsconfig.json.
 */
import { FixtureDataSource } from "@/data/fixtureSource";
import { NODES } from "@/data/fixture/nodes";

const ds = new FixtureDataSource();
let seed = Number(process.argv[2] ?? 12345);
const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
const pick = <T>(a: T[]): T => a[Math.floor(rnd() * a.length)];
const hasKids = new Set(NODES.filter((n) => n.parentId).map((n) => n.parentId!));

let checks = 0;
let walks = 0;
const failures: string[] = [];
const fail = (m: string) => {
  if (failures.length < 15) failures.push(m);
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Q = Record<string, any>;
const get = (q: Q) =>
  ds.getScopeView({ radius: 1, showContainment: true, ...q } as never);
type View = Awaited<ReturnType<typeof get>>;

function wellFormed(v: View, tag: string) {
  const ids = new Set<string>();
  for (const n of v.nodes) {
    if (ids.has(n.id)) fail(`${tag}: duplicate node ${n.id}`);
    ids.add(n.id);
  }
  for (const n of v.nodes)
    if (n.containerId && !ids.has(n.containerId))
      fail(`${tag}: ${n.id} sits in a missing box`);
  for (const r of v.relations)
    if (!ids.has(r.sourceId) || !ids.has(r.targetId))
      fail(`${tag}: relation ${r.id} has a missing end`);
}

const sig = (v: View) =>
  v.nodes
    .map((n) => `${n.id}>${n.containerId ?? ""}`)
    .sort()
    .join("|");

async function walk(base: Q, label: string) {
  walks++;
  let open: string[] = [];
  let expanded: string[] = [];
  for (let step = 0; step < 7; step++) {
    const q = { ...base, openIds: open, expandedIds: expanded };
    const state = `[${label} ${JSON.stringify(base)} open=${open.join(",")} expanded=${expanded.join(",")}]`;
    const v = await get(q);
    wellFormed(v, label);
    if (v.truncated > 0) return; // size caps legitimately hide nodes
    const sample = [...v.nodes].sort(() => rnd() - 0.5).slice(0, 8);

    for (const n of sample) {
      // Expanding: a chip means the click works, no chip means nothing would be added.
      if (!expanded.includes(n.id)) {
        const v2 = await get({ ...q, expandedIds: [...expanded, n.id] });
        if (v2.truncated === 0) {
          const grew = v2.nodes.length > v.nodes.length;
          checks++;
          if (n.externalCount > 0 && !grew)
            fail(`"${n.name}" shows +${n.externalCount} but expanding adds nothing ${state}`);
          if (n.externalCount === 0 && grew)
            fail(`"${n.name}" shows no expand count but expanding adds nodes ${state}`);
        }
      }
      // Opening in place: offered means contents appear inside it, not offered means no change.
      if (!n.open && !open.includes(n.id) && n.childCount > 0) {
        const v3 = await get({ ...q, openIds: [...open, n.id] });
        if (v3.truncated === 0) {
          checks++;
          if (n.openable) {
            const me = v3.nodes.find((x) => x.id === n.id);
            if (!me?.open) fail(`"${n.name}" offers open but is not drawn open ${state}`);
            if (!v3.nodes.some((x) => x.containerId === n.id))
              fail(`"${n.name}" offers open but nothing moves inside it ${state}`);
          } else if (sig(v3) !== sig(v)) {
            fail(`"${n.name}" offers no open but opening it changes the view ${state}`);
          }
        }
      }
    }

    const openable = v.nodes.filter((n) => n.openable && !n.open && !open.includes(n.id));
    const chips = v.nodes.filter((n) => n.externalCount > 0 && !expanded.includes(n.id));
    if (openable.length && (rnd() < 0.5 || !chips.length)) open = [...open, pick(openable).id];
    else if (chips.length) expanded = [...expanded, pick(chips).id];
    else return;
  }
}

(async () => {
  const roots = NODES.filter((n) => hasKids.has(n.id)).map((n) => n.id);
  await walk({ mode: "inside", rootId: null }, "landscape");
  for (let i = 0; i < 120; i++)
    await walk({ mode: "inside", rootId: pick(roots), showExternal: rnd() < 0.3 }, "inside");
  for (let i = 0; i < 160; i++)
    await walk({ mode: "around", rootId: pick(NODES).id, radius: pick([1, 2]) }, "focus");

  console.log(`${walks} walks, ${checks} checks`);
  if (failures.length) {
    console.log("FAILED:\n  " + failures.join("\n  "));
    process.exit(1);
  }
  console.log("All view invariants hold.");
})();
