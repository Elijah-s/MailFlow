'use strict';
const fs = require('node:fs');
try {
    const pid = Number(process.argv[2] || fs.readFileSync('/tmp/mail-worker.pid','utf8'));
    if (!Number.isSafeInteger(pid) || pid<=0) throw Error();
    process.kill(pid,0);
    const file = process.env.MAIL_TEST_ROOT ? process.env.MAIL_TEST_ROOT+'/owner-'+pid : '/tmp/mail-worker-'+pid;
    const beat = JSON.parse(fs.readFileSync(file,'utf8'));
    if (!process.env.MAIL_TEST_ROOT && (!beat.boot || beat.boot!==fs.readFileSync('/tmp/mail-worker.boot','utf8').trim())) throw Error();
    const age=Date.now()-beat.at;
    if (!beat.epoch || beat.pid!==pid || !(age>=0 && age<25000)) process.exitCode=1;
} catch { process.exitCode=1; }
