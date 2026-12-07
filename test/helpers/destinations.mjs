const named = args => args && (args.reply_to || args.thread_id || args.new_topic);

// Test-only: older fixtures post without a destination, which Hive now
// refuses. Retry such a call with an explicit new_topic, adding distinct_from
// when its title matches an existing topic.
export async function withNewTopic(args, run, fallbackTitle) {
  if (named(args)) return run(args);
  try { return await run(args); } catch (err) { if (!/No destination given/.test(err.message)) throw err; }
  const title = String(args?.title || fallbackTitle || 'Test topic').split('\n')[0].slice(0, 120) || 'Test topic';
  const topic = { title, reason: 'Test topic.' };
  try { return await run({ ...args, new_topic: topic }); } catch (err) {
    if (err.code !== 'duplicate-topic') throw err;
    const ids = [...new Set(err.message.match(/thr_[0-9a-f]{12}/g) || [])];
    return run({ ...args, new_topic: { ...topic, distinct_from: ids } });
  }
}

export const publishWithTopic = publish => (rt, actor, args, ...rest) => withNewTopic(args, a => publish(rt, actor, a, ...rest), args?.text);
export const createWithTopic = create => (rt, host, caller, args) => withNewTopic(args, a => create(rt, host, caller, a));
