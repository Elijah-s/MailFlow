// Independent clocks keep delayed IMAP work from holding up either preloader.
function scheduleBackground({ cron, sync, translation, summary, logger = console }) {
    let stopping = false;
    const active = new Map();
    const timers = [['sync','0,30',sync], ['translation','5,35',translation], ['summary','10,40',summary]].map(([name,minutes,run]) =>
        cron.schedule(minutes+' * * * *', () => {
            if (stopping || active.has(name)) return;
            const start = Date.now();
            const work = Promise.resolve().then(run).catch(error => logger.error('[Cron]', name, error.code || error.name))
                .finally(() => {
                    active.delete(name);
                    logger.info(JSON.stringify({event:'scheduled_work', name, durationMs:Date.now()-start}));
                });
            active.set(name,work);
            return work;
        }, {timezone:'Asia/Shanghai'}));
    return {
        stop() { stopping = true; for (const timer of timers) timer.stop(); },
        drain() { return Promise.allSettled([...active.values()]); },
    };
}
module.exports = {scheduleBackground};
