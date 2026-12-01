import { mergeParallel } from "./mergeParallel";
import MiniSearch, { type SearchResult } from "minisearch";
import { NODE_KINDS, RELATION_TYPES } from "@/domain/registry";
import type {
  Diagram,
  Doc,
  DocTarget,
  GraphNode,
  GraphView,
  Health,
  Id,
  MonitoringSnapshot,
  NodeDetails,
  NodeKind,
  NodeView,
  Relation,
  RelationView,
  SearchHit,
  SearchOptions,
} from "@/domain/types";
import {
  type DataSource,
  type DocFamily,
  type DocSupportView,
  type LinkedDoc,
  type ScopeQuery,
  targetKey,
} from "./datasource";
import { DIAGRAMS } from "./fixture/diagrams";
import type { ComplianceModel } from "@/domain/compliance";
import {
  CONTROLS,
  FRAMEWORKS,
  PROGRAMMES,
  REQUIREMENTS,
  SUPPORTS,
} from "./fixture/compliance";
import { ALL_DOCS as DOCS } from "./fixture/records";
import { buildMonitoring } from "./fixture/monitoring";
import { NODES } from "./fixture/nodes";
import { buildSnapshot, type GraphSnapshot } from "@/domain/analysis";
import { RELATIONS } from "./fixture/relations";

const HEALTH_RANK: Record<Health, number> = {
  unknown: 0,
  healthy: 1,
  degraded: 2,
  down: 3,
};

interface IndexDoc {
  key: string;
  type: "node" | "relation" | "doc";
  refId: string;
  title: string;
  body: string;
  tags: string;
  meta: string;
  kind?: string;
}

/** In-memory implementation backed by static fixtures. */
export class FixtureDataSource implements DataSource {
  private nodes = new Map<Id, GraphNode>();
  private relations = new Map<Id, Relation>();
  private children = new Map<Id, Id[]>();
  private relsBySource = new Map<Id, Relation[]>();
  private relsByTarget = new Map<Id, Relation[]>();
  private docs = new Map<Id, Doc>();
  private docsByTarget = new Map<string, Doc[]>();
  private diagramsByTarget = new Map<string, Diagram[]>();
  private monitoring = new Map<Id, MonitoringSnapshot | null>();
  private index: MiniSearch<IndexDoc>;
  private indexDocs = new Map<string, IndexDoc>();

  constructor() {
    for (const n of NODES) this.nodes.set(n.id, n);
    for (const n of NODES) {
      if (n.parentId) {
        const list = this.children.get(n.parentId) ?? [];
        list.push(n.id);
        this.children.set(n.parentId, list);
      }
    }
    for (const r of RELATIONS) {
      this.relations.set(r.id, r);
      push(this.relsBySource, r.sourceId, r);
      push(this.relsByTarget, r.targetId, r);
    }
    for (const d of DOCS) {
      this.docs.set(d.id, d);
      for (const t of d.attachedTo) push(this.docsByTarget, targetKey(t), d);
    }
    for (const dg of DIAGRAMS) {
      for (const t of dg.attachedTo)
        push(this.diagramsByTarget, targetKey(t), dg);
    }
    for (const n of NODES) this.monitoring.set(n.id, buildMonitoring(n));

    this.index = new MiniSearch<IndexDoc>({
      idField: "key",
      fields: ["title", "body", "tags", "meta"],
      storeFields: ["type", "refId", "title", "kind"],
      searchOptions: {
        boost: { title: 4, tags: 2, meta: 1.5 },
        prefix: true,
        fuzzy: 0.2,
      },
    });
  }

  /* ---------------- Nodes ---------------- */

  async getNode(id: Id) {
    return this.nodes.get(id);
  }

  async getRootNodes() {
    return NODES.filter((n) => n.parentId === null);
  }

  async getNodesByKind(kind: NodeKind) {
    return NODES.filter((n) => n.kind === kind);
  }

  async getChildren(id: Id) {
    return (this.children.get(id) ?? [])
      .map((c) => this.nodes.get(c)!)
      .filter(Boolean);
  }

  async getAncestors(id: Id) {
    const chain: GraphNode[] = [];
    let cur = this.nodes.get(id);
    while (cur?.parentId) {
      const p = this.nodes.get(cur.parentId);
      if (!p) break;
      chain.unshift(p);
      cur = p;
    }
    return chain;
  }

  /* ---------------- Relations ---------------- */

  async getRelation(id: Id) {
    return this.relations.get(id);
  }

  async getRelationsOf(nodeId: Id) {
    return [
      ...(this.relsBySource.get(nodeId) ?? []),
      ...(this.relsByTarget.get(nodeId) ?? []),
    ];
  }

  /* ---------------- Scoped views ---------------- */

  async getContents(id: Id | null) {
    return this.contentsOf(id);
  }

  private contentsOf(id: Id | null): GraphNode[] {
    if (id === null) return NODES.filter((n) => n.parentId === null);
    const node = this.nodes.get(id);
    if (!node) return [];
    if (node.kind === "team") {
      // A team "contains" what it owns, at the highest level it owns it.
      return NODES.filter((n) => {
        if (n.ownerId !== id) return false;
        const parent = n.parentId ? this.nodes.get(n.parentId) : undefined;
        return !parent || parent.ownerId !== id;
      });
    }
    return (this.children.get(id) ?? [])
      .map((c) => this.nodes.get(c)!)
      .filter(Boolean);
  }

  private subtreeCache = new Map<Id, Set<Id>>();
  /** A node and everything contained in it, at any depth. */
  private subtree(id: Id): Set<Id> {
    let set = this.subtreeCache.get(id);
    if (set) return set;
    set = new Set<Id>([id]);
    for (const c of this.children.get(id) ?? [])
      for (const d of this.subtree(c)) set.add(d);
    this.subtreeCache.set(id, set);
    return set;
  }

  /**
   * The far end of every relation that leaves a node, including the ones that leave what it
   * contains: a relation of a table is a relation of its database. Relations between the node
   * and its own contents, or inside it, are not included.
   */
  private peersOf(id: Id, hidden: Set<string>): Id[] {
    const sub = this.subtree(id);
    const out = new Set<Id>();
    for (const d of sub)
      for (const r of [
        ...(this.relsBySource.get(d) ?? []),
        ...(this.relsByTarget.get(d) ?? []),
      ]) {
        if (hidden.has(r.type)) continue;
        const other = r.sourceId === d ? r.targetId : r.sourceId;
        if (!sub.has(other)) out.add(other);
      }
    return [...out];
  }

  /** Containment chain from the top-most ancestor down to the node itself. */
  private chainOf(id: Id): Id[] {
    const chain: Id[] = [];
    let cur = this.nodes.get(id);
    while (cur) {
      chain.unshift(cur.id);
      cur = cur.parentId ? this.nodes.get(cur.parentId) : undefined;
    }
    return chain;
  }

  async getScopeView(q: ScopeQuery): Promise<GraphView> {
    const MAX_AROUND = 60;
    const MAX_GHOSTS = 14;
    const hidden = new Set<string>(q.hiddenRelationTypes ?? []);
    const showContainment = q.showContainment ?? true;
    const rootId = q.rootId;
    const rootChain = rootId ? this.chainOf(rootId) : [];
    const expandedAll = new Set<Id>(q.expandedIds ?? []);
    const openSet = new Set<Id>(q.openIds ?? []);
    // THE rule, for every kind of view. What stands for a node here is the highest ancestor of
    // it that does not also contain the root of the view:
    //  - a sibling of the root, or anything in the same container, stands for itself;
    //  - anything in another branch is stood for by the node where its branch splits off
    //    (a whole data centre, a whole system), and its relations bubble up onto that node;
    //  - what is inside the root: a member in an inside view, the root itself in a focus view;
    //  - the root itself and its containers stand for themselves (the frames name them).
    // Opening a node shows its contents one level down, and the relations drop to them.
    const rep = (id: Id): Id => {
      const c = this.chainOf(id);
      let i = 0;
      while (i < c.length && i < rootChain.length && c[i] === rootChain[i]) i++;
      if (i === c.length) return id;
      if (i === rootChain.length) return q.mode === "around" && rootId ? rootId : c[i];
      return c[i];
    };

    /* 1. Decide what is visible: one fixpoint, the same for every kind of view.
     *
     * Visibility and expansion depend on each other. Opening a node shows its contents, expanding
     * a node shows what it connects to, and what that brings in can itself be opened, and its
     * contents expanded, and so on. So nothing is decided in phases. The two steps below repeat
     * until nothing new appears, and a node that becomes visible by ANY route (the view's own
     * level, an outside node, a node reached by expanding, the contents of an opened box) is
     * treated exactly like every other: it can be opened and it can be expanded.
     */

    // Outside nodes need a root to be outside of. A team's contents are scattered over the whole
    // hierarchy, so it has none either.
    const outsideAllowed =
      q.mode === "around" ||
      (rootId !== null && this.nodes.get(rootId)?.kind !== "team");
    /** Nodes drawn at the view's own level, in the order they were found. */
    const top: Id[] = [];
    const topSet = new Set<Id>();
    /** Relation hops from the root (focus views). */
    const dist = new Map<Id, number>();
    /** Top nodes that are not part of the starting view: outside nodes, or nodes reached by expanding. */
    const extra = new Set<Id>();
    const addTop = (id: Id, hops: number, isExtra: boolean) => {
      if (topSet.has(id)) return;
      topSet.add(id);
      top.push(id);
      dist.set(id, hops);
      if (isExtra) extra.add(id);
    };
    /** Contents of opened nodes: each such node and the box it sits in. */
    const containerOf = new Map<Id, Id>();
    const isVisible = (id: Id) => topSet.has(id) || containerOf.has(id);
    /** Is `c` the node `id` sits in, or one of the boxes around that? (A box never goes inside itself.) */
    const nestedUnder = (id: Id, c: Id) => {
      for (let at: Id | undefined = id; at !== undefined; at = containerOf.get(at))
        if (at === c) return true;
      return false;
    };
    /**
     * Opening a node claims its contents. They are drawn inside it even if they were already
     * shown at the view's own level (a team owns systems that may be on screen already), so
     * opening always changes the view. Only a node already inside another opened box stays there.
     */
    const openContents = () => {
      containerOf.clear();
      // No depth limit: a node is placed at most once and only an opened node is entered, so
      // this always ends, and every box was opened by an explicit click.
      const walk = (id: Id) => {
        for (const c of this.contentsOf(id)) {
          if (containerOf.has(c.id) || rootChain.includes(c.id) || nestedUnder(id, c.id))
            continue;
          containerOf.set(c.id, id);
          if (openSet.has(c.id)) walk(c.id);
        }
      };
      for (const id of top) if (openSet.has(id)) walk(id);
    };
    /** The top-level node a visible node belongs to (itself, or the box it is inside). */
    const topOf = (id: Id): Id => {
      let at = id;
      while (!topSet.has(at)) {
        const c = containerOf.get(at);
        if (c === undefined) break;
        at = c;
      }
      return at;
    };
    /**
     * What expanding a node would bring in: the nodes that would stand for what it connects to
     * and that are not shown yet. Expanding uses this, and so does the expand count on the node,
     * so a node offers an expansion exactly when clicking it can change the view.
     */
    const wouldAdd = (id: Id): Id[] => {
      if (!outsideAllowed) return [];
      const out = new Set<Id>();
      for (const p of this.peersOf(id, hidden)) {
        const t = rep(p);
        if (rootChain.includes(t) || isVisible(t)) continue;
        out.add(t);
      }
      return [...out];
    };

    // The starting view.
    let truncated = 0;
    if (q.mode === "inside") {
      for (const c of this.contentsOf(rootId)) addTop(c.id, 0, false);
    } else if (rootId && this.nodes.has(rootId)) {
      addTop(rootId, 0, false);
      const queue: Id[] = [rootId];
      while (queue.length) {
        const cur = queue.shift()!;
        const d = dist.get(cur)!;
        if (d >= Math.max(1, q.radius)) continue;
        for (const p of this.peersOf(cur, hidden)) {
          const t = rep(p);
          // The containers of the focused node are where we already are (the frames name them).
          if (rootChain.includes(t)) continue;
          if (!topSet.has(t)) {
            addTop(t, d + 1, false);
            queue.push(t);
          }
        }
      }
    }

    // Open and expand, again and again, until nothing new appears.
    const expandedList = q.expandedIds ?? [];
    const maxExtra =
      q.mode === "inside" ? MAX_GHOSTS + 8 * expandedList.length : Infinity;
    const skipped = new Set<Id>();
    for (let grew = true; grew; ) {
      grew = false;
      openContents();
      const pending = new Set<Id>(expandedList.filter(isVisible));
      // "Outside links": everything of the view's own contents counts as expanded.
      if (q.showExternal && q.mode === "inside")
        for (const id of [...top, ...containerOf.keys()])
          if (!extra.has(topOf(id))) pending.add(id);
      for (const ex of pending) {
        const hops = dist.get(topOf(ex)) ?? 0;
        for (const t of wouldAdd(ex)) {
          if (isVisible(t)) continue; // brought in earlier in this pass
          if (extra.size >= maxExtra) {
            skipped.add(t);
            continue;
          }
          addTop(t, hops + 1, true);
          grew = true;
        }
      }
    }
    openContents();

    // A focus view has a size cap; the nodes found first are the ones kept.
    if (q.mode === "around") {
      const cap = MAX_AROUND + 12 * expandedList.length;
      if (top.length > cap) {
        truncated += top.length - cap;
        for (const id of top.splice(cap)) {
          topSet.delete(id);
          extra.delete(id);
          dist.delete(id);
        }
        openContents();
      }
    }
    truncated += skipped.size;

    // What the rest of the builder works with.
    const members: Id[] = [];
    const ghostSet = new Set<Id>();
    const place = (id: Id) => {
      if (q.mode === "inside" && extra.has(id)) ghostSet.add(id);
      else members.push(id);
    };
    for (const id of top) if (!containerOf.has(id)) place(id);
    for (const id of containerOf.keys()) place(id);
    const memberSet = new Set<Id>(members);
    /** Nodes in a focus view that are there only because something was expanded. */
    const reached = q.mode === "around" ? extra : new Set<Id>();

    const visible = new Set<Id>([...memberSet, ...ghostSet]);

    /* 3. Direct relations between visible nodes. */
    const relations: RelationView[] = [];
    const directPairs = new Set<string>();
    const seen = new Set<Id>();
    for (const id of visible) {
      for (const r of this.relsBySource.get(id) ?? []) {
        if (seen.has(r.id) || hidden.has(r.type) || !visible.has(r.targetId))
          continue;
        if (
          ghostSet.has(r.sourceId) &&
          ghostSet.has(r.targetId) &&
          !expandedAll.has(r.sourceId) &&
          !expandedAll.has(r.targetId)
        )
          continue;
        seen.add(r.id);
        directPairs.add(`${r.sourceId}>${r.targetId}`);
        relations.push({
          ...r,
          docCount: (this.docsByTarget.get(`relation:${r.id}`) ?? []).length,
        });
      }
    }

    /* 4. Lift relations between deeper nodes up to the visible level (inside mode). */
    {
      // Always: a relation between things inside two visible nodes is drawn between those nodes.
      const lifted = new Map<string, { s: Id; t: Id; via: Relation[] }>();
      for (const r of RELATIONS) {
        if (hidden.has(r.type) || seen.has(r.id)) continue;
        const ls = this.liftTo(r.sourceId, visible);
        const lt = this.liftTo(r.targetId, visible);
        if (!ls || !lt || ls === lt) continue;
        if (
          ghostSet.has(ls) &&
          ghostSet.has(lt) &&
          !expandedAll.has(ls) &&
          !expandedAll.has(lt)
        )
          continue;
        if (directPairs.has(`${ls}>${lt}`)) continue;
        const key = `${ls}>${lt}`;
        const entry = lifted.get(key) ?? { s: ls, t: lt, via: [] };
        entry.via.push(r);
        lifted.set(key, entry);
      }
      for (const { s, t, via } of lifted.values()) {
        const types = new Set(via.map((v) => v.type));
        const type = types.size === 1 ? via[0].type : "depends_on";
        relations.push({
          id: `derived|${s}|${t}|${via.map((v) => v.id).join(",")}`,
          type,
          sourceId: s,
          targetId: t,
          name: via.length === 1 ? via[0].name : `${via.length} relations`,
          description:
            "Lifted from relations between nodes inside these components.",
          lifecycle: "active",
          props: {},
          docCount: 0,
          derived: true,
          kinds: [...types],
          mixed: types.size > 1,
          viaIds: via.map((v) => v.id),
        });
      }
    }

    /* 5. Containment lines between visible members. */
    const containment: GraphView["containment"] = [];
    if (showContainment) {
      for (const id of memberSet) {
        const n = this.nodes.get(id)!;
        if (
          n.parentId &&
          memberSet.has(n.parentId) &&
          containerOf.get(id) !== n.parentId
        )
          containment.push({ parentId: n.parentId, childId: id });
      }
    }

    /* 6. Node view models. */
    const ordered = [...members, ...ghostSet];
    /**
     * Whether opening this node in place changes the view: it is already open (so it can be
     * closed), or some of its contents are free to move inside it. Same rules as openContents,
     * so the chip is shown exactly when it works.
     */
    const openable = (id: Id) =>
      (openSet.has(id) && this.contentsOf(id).length > 0) ||
      this.contentsOf(id).some(
        (c) =>
          !containerOf.has(c.id) &&
          !rootChain.includes(c.id) &&
          !nestedUnder(id, c.id),
      );
    const nodes: NodeView[] = ordered.map((id) => {
      const n = this.nodes.get(id)!;
      const isGhost = ghostSet.has(id);
      // The same function expanding uses, so a chip shows exactly when clicking it can change the view.
      const externalCount = wouldAdd(id).length;
      return {
        ...n,
        role: isGhost
          ? "ghost"
          : q.mode === "around" && id === rootId
            ? "root"
            : "member",
        health: this.healthOf(n),
        childCount: this.contentsOf(id).length,
        alertCount: this.alertsOf(n.id),
        externalCount,
        reached: reached.has(id),
        details: this.detailsOf(n),
        containerId: containerOf.get(id) ?? null,
        openable: openable(id),
        open:
          openSet.has(id) &&
          (memberSet.has(id) || ghostSet.has(id)) &&
          this.contentsOf(id).length > 0,
      };
    });
    return {
      nodes,
      relations: mergeParallel(relations),
      containment,
      truncated,
    };
  }

  /** Nearest ancestor-or-self of `id` that is in `set`. */
  private snapshot?: GraphSnapshot;

  async getSnapshot(): Promise<GraphSnapshot> {
    this.snapshot ??= buildSnapshot(
      this.nodes.values(),
      this.relations.values(),
      "fixture",
    );
    return this.snapshot;
  }

  private liftTo(id: Id, set: Set<Id>): Id | undefined {
    let cur = this.nodes.get(id);
    while (cur) {
      if (set.has(cur.id)) return cur.id;
      cur = cur.parentId ? this.nodes.get(cur.parentId) : undefined;
    }
    return undefined;
  }

  private detailsOf(n: GraphNode): NodeDetails {
    const mon = this.monitoring.get(n.id) ?? null;
    const head = mon?.metrics[0];
    const owner = n.ownerId ? this.nodes.get(n.ownerId) : undefined;
    return {
      properties: Object.keys(n.props).length,
      docs: (this.docsByTarget.get(`node:${n.id}`) ?? []).length,
      diagrams: (this.diagramsByTarget.get(`node:${n.id}`) ?? []).length,
      relations:
        (this.relsBySource.get(n.id)?.length ?? 0) +
        (this.relsByTarget.get(n.id)?.length ?? 0),
      monitoring: mon
        ? {
            health: mon.health,
            alerts: mon.alerts.length,
            headline: head
              ? { label: head.label, value: head.current, unit: head.unit }
              : undefined,
          }
        : null,
      owner: owner ? { id: owner.id, name: owner.name } : null,
    };
  }

  /** How many nodes in this one, itself included, report degraded or down. */
  private alertsOf(id: Id): number {
    let n = 0;
    const stack = [id];
    while (stack.length) {
      const cur = stack.pop()!;
      const h = this.monitoring.get(cur)?.health;
      if (h === "degraded" || h === "down") n++;
      stack.push(...(this.children.get(cur) ?? []));
    }
    return n;
  }

  private healthOf(n: GraphNode): Health {
    const snap = this.monitoring.get(n.id);
    if (snap) return snap.health;
    // Anything that contains other nodes rolls up the worst health inside it.
    let worst: Health = "unknown";
    const stack = [...(this.children.get(n.id) ?? [])];
    while (stack.length) {
      const id = stack.pop()!;
      const s = this.monitoring.get(id);
      if (s && HEALTH_RANK[s.health] > HEALTH_RANK[worst]) worst = s.health;
      stack.push(...(this.children.get(id) ?? []));
    }
    return worst;
  }

  /* ---------------- Docs, diagrams, monitoring ---------------- */

  async getDocsFor(target: DocTarget) {
    return [...(this.docsByTarget.get(targetKey(target)) ?? [])].sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt),
    );
  }

  async getDoc(id: Id) {
    return this.docs.get(id);
  }

  async getCompliance(): Promise<ComplianceModel> {
    return {
      frameworks: FRAMEWORKS,
      requirements: REQUIREMENTS,
      controls: CONTROLS,
      programmes: PROGRAMMES,
      supports: SUPPORTS,
      docs: [...this.docs.values()],
    };
  }

  async getDocSupports(docId: Id): Promise<DocSupportView[]> {
    const out: DocSupportView[] = [];
    for (const sp of SUPPORTS.filter((x) => x.docId === docId)) {
      const programme = PROGRAMMES.find((p) => p.id === sp.programmeId);
      const requirement = REQUIREMENTS.find((r) => r.id === sp.requirementId);
      const framework = FRAMEWORKS.find(
        (f) => f.id === requirement?.frameworkId,
      );
      if (!programme || !requirement || !framework) continue;
      out.push({
        programme,
        system: this.nodes.get(programme.nodeId),
        framework,
        requirement,
        role: sp.role,
        controls: CONTROLS.filter((c) =>
          c.requirementIds.includes(requirement.id),
        ).map((control) => ({
          control,
          nodes: control.enforcedAt
            .map((id) => this.nodes.get(id))
            .filter((n): n is GraphNode => !!n),
        })),
      });
    }
    return out;
  }

  async getDocFamily(id: Id): Promise<DocFamily> {
    const me = this.docs.get(id);
    const parentId = me?.record?.parentId;
    const all = [...this.docs.values()];
    return {
      parent: parentId ? this.docs.get(parentId) : undefined,
      children: all
        .filter((d) => d.record?.parentId === id)
        .sort((a, b) => (a.record?.order ?? 0) - (b.record?.order ?? 0)),
      deviations: all.filter(
        (d) => d.record?.deviation?.raisedAgainst.docId === id,
      ),
    };
  }

  async getLinkedDocs(id: Id): Promise<LinkedDoc[]> {
    const out: LinkedDoc[] = [];
    for (const l of this.docs.get(id)?.record?.links ?? []) {
      const doc = this.docs.get(l.targetDocId);
      if (doc) out.push({ type: l.type, direction: "out", doc });
    }
    for (const d of this.docs.values())
      for (const l of d.record?.links ?? [])
        if (l.targetDocId === id)
          out.push({ type: l.type, direction: "in", doc: d });
    return out;
  }

  async getDiagramsFor(target: DocTarget) {
    return this.diagramsByTarget.get(targetKey(target)) ?? [];
  }

  async getDocCounts(targets: DocTarget[]) {
    const out: Record<string, number> = {};
    for (const t of targets)
      out[targetKey(t)] = (this.docsByTarget.get(targetKey(t)) ?? []).length;
    return out;
  }

  async getMonitoring(nodeId: Id) {
    return this.monitoring.get(nodeId) ?? null;
  }

  /* ---------------- Search ---------------- */

  private indexReady = false;
  /** The search index is built on the first search, not at start-up. */
  private ensureIndex() {
    if (this.indexReady) return;
    this.indexReady = true;
    this.buildIndex();
  }

  private buildIndex() {
    const docs: IndexDoc[] = [];
    const nameOf = (id: Id) => this.nodes.get(id)?.name ?? id;

    for (const n of NODES) {
      const kind = NODE_KINDS[n.kind];
      const path = this.pathOf(n).join(" ");
      docs.push({
        key: `node:${n.id}`,
        type: "node",
        refId: n.id,
        title: n.name,
        body: `${n.summary} ${Object.values(n.props).join(" ")}`,
        tags: n.tags.join(" "),
        meta: `${kind.label} ${path} ${n.ownerId ? nameOf(n.ownerId) : ""} ${n.lifecycle} ${n.external ? "external" : ""}`,
        kind: n.kind,
      });
    }
    for (const r of RELATIONS) {
      const def = RELATION_TYPES[r.type];
      docs.push({
        key: `relation:${r.id}`,
        type: "relation",
        refId: r.id,
        title:
          r.name ?? `${nameOf(r.sourceId)} ${def.label} ${nameOf(r.targetId)}`,
        body: `${r.description ?? ""} ${Object.values(r.props).join(" ")}`,
        tags: r.type.replace(/_/g, " "),
        meta: `${nameOf(r.sourceId)} ${def.label} ${nameOf(r.targetId)} relation`,
      });
    }
    for (const d of DOCS) {
      docs.push({
        key: `doc:${d.id}`,
        type: "doc",
        refId: d.id,
        title: d.title,
        body: d.content.replace(/[#*`|>_-]/g, " "),
        tags: `${d.docType} ${d.audience.join(" ")}`,
        meta:
          d.attachedTo.map((t) => this.targetName(t)).join(" ") +
          ` ${d.author}`,
      });
    }
    for (const d of docs) this.indexDocs.set(d.key, d);
    this.index.addAll(docs);
  }

  private pathOf(n: GraphNode): string[] {
    const out: string[] = [];
    let cur: GraphNode | undefined = n;
    while (cur) {
      out.unshift(cur.name);
      cur = cur.parentId ? this.nodes.get(cur.parentId) : undefined;
    }
    return out;
  }

  private targetName(t: DocTarget): string {
    if (t.type === "node") return this.nodes.get(t.id)?.name ?? t.id;
    const r = this.relations.get(t.id);
    if (!r) return t.id;
    return (
      r.name ??
      `${this.nodes.get(r.sourceId)?.name} ${RELATION_TYPES[r.type].label} ${this.nodes.get(r.targetId)?.name}`
    );
  }

  async search(query: string, opts: SearchOptions = {}): Promise<SearchHit[]> {
    const q = query.trim();
    if (!q) return [];
    this.ensureIndex();
    const types = opts.types?.length ? new Set(opts.types) : null;
    const kinds = opts.kinds?.length ? new Set<string>(opts.kinds) : null;
    // Choosing a node kind narrows the results to nodes of that kind.
    const filter = (r: SearchResult) => {
      if (types && !types.has(r.type)) return false;
      if (kinds && !(r.type === "node" && kinds.has(r.kind as string)))
        return false;
      return true;
    };

    let results = this.index.search(q, { combineWith: "AND", filter });
    if (results.length === 0)
      results = this.index.search(q, { combineWith: "OR", filter });

    const limit = opts.limit ?? 30;
    const hits: SearchHit[] = [];
    for (const res of results.slice(0, limit)) {
      const idx = this.indexDocs.get(res.id as string)!;
      hits.push(this.toHit(idx, res.score, res.terms));
    }
    return hits;
  }

  private toHit(idx: IndexDoc, score: number, terms: string[]): SearchHit {
    if (idx.type === "node") {
      const n = this.nodes.get(idx.refId)!;
      const kind = NODE_KINDS[n.kind];
      const anc = this.pathOf(n).slice(0, -1);
      return {
        key: idx.key,
        type: "node",
        id: n.id,
        title: n.name,
        subtitle: [kind.label, ...(anc.length ? [anc.join(" › ")] : [])].join(
          " · ",
        ),
        snippet: n.summary,
        kind: n.kind,
        anchorNodeId: n.id,
        score,
        terms,
      };
    }
    if (idx.type === "relation") {
      const r = this.relations.get(idx.refId)!;
      const def = RELATION_TYPES[r.type];
      const s = this.nodes.get(r.sourceId)?.name;
      const t = this.nodes.get(r.targetId)?.name;
      return {
        key: idx.key,
        type: "relation",
        id: r.id,
        title: r.name ?? `${s} ${def.label} ${t}`,
        subtitle: `Relation · ${s} ${def.label} ${t}`,
        snippet: r.description,
        relationType: r.type,
        anchorNodeId: r.sourceId,
        score,
        terms,
      };
    }
    const d = this.docs.get(idx.refId)!;
    const first = d.attachedTo[0];
    const anchor =
      first.type === "node" ? first.id : this.relations.get(first.id)!.sourceId;
    return {
      key: idx.key,
      type: "doc",
      id: d.id,
      title: d.title,
      subtitle: `Document · ${d.docType} · ${d.attachedTo.map((t) => this.targetName(t)).join(", ")}`,
      snippet: snippetFor(d.content, terms),
      docType: d.docType,
      anchorNodeId: anchor,
      score,
      terms,
    };
  }
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function snippetFor(content: string, terms: string[]): string {
  const plain = content
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[#*`>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const lower = plain.toLowerCase();
  let pos = -1;
  for (const t of terms) {
    pos = lower.indexOf(t.toLowerCase());
    if (pos >= 0) break;
  }
  if (pos < 0) return plain.slice(0, 140);
  const start = Math.max(0, pos - 50);
  return (start > 0 ? "…" : "") + plain.slice(start, start + 150) + "…";
}
