import assert from 'node:assert/strict';

const parentOf = (raw) => raw.dependencies.find((d) => d.type === 'parent-child')?.depends_on_id ?? null;

// Beads writes a reorganisation makes, on a pickupFixture's live issues.
export function fakeRestructure(f) {
  const { live } = f;
  let version = 1000;
  const calls = [];
  const context = () => ({ issues: structuredClone(Object.values(live)), errors: [] });
  let nextId = 0;
  f.behaviour = { restructure: null, beforeRestructureCheck: null };
  Object.assign(f.rt.beads, {
    createMany: async ({ nodes }, actor, opId, check) => {
      calls.push('createMany');
      check(context());
      const ids = {};
      for (const n of nodes) {
        const id = `new-${++nextId}`;
        live[id] = { id, title: n.title, status: 'open', issue_type: 'epic', updated_at: `r${++version}`, description: n.goal, metadata: { hive_kind: 'workstream', hive_op: opId, hive_cell: n.cellId }, dependencies: [{ issue_id: id, depends_on_id: n.parentKey ? ids[n.parentKey] : n.parentId, type: 'parent-child' }] };
        ids[n.key] = id;
      }
      return { ids };
    },
    restructure: async (steps, actor, opId, check) => {
      calls.push('restructure');
      f.behaviour.beforeRestructureCheck?.();
      check(context());
      if (f.behaviour.restructure) throw f.behaviour.restructure;
      for (const s of steps) {
        assert.ok(live[s.id], `${s.id} exists`);
        if (s.op === 'move') {
          assert.equal(parentOf(live[s.id]), s.from);
          assert.ok(live[s.to], `${s.to} exists`);
          live[s.id].dependencies = [...live[s.id].dependencies.filter(d => d.type !== 'parent-child'), { issue_id: s.id, depends_on_id: s.to, type: 'parent-child' }];
        } else if (s.op === 'rename') live[s.id].title = s.title;
        else if (s.op === 'close') Object.assign(live[s.id], { status: 'closed', close_reason: s.reason });
        live[s.id].updated_at = `r${++version}`;
      }
      return { status: 'ok' };
    },
    deleteMany: async (ids, actor, check) => {
      calls.push(`deleteMany:${ids.join(',')}`);
      check(context());
      for (const id of ids) delete live[id];
      return {};
    },
  });
  f.calls = calls;
  return f;
}
