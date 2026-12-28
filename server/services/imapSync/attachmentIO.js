const fs = require('node:fs');
const crypto = require('node:crypto');
const { setImmediate: yieldTurn } = require('node:timers/promises');
const waiters = [];
let active = 0;
async function limited(work) {
    if (active >= 2) await new Promise(resolve=>waiters.push(resolve));
    else active++;
    try { return await work(); }
    finally {
        const next=waiters.shift();
        if (next) next(); else active--;
    }
}
function digest(bytes) {
    return limited(async () => {
        const hash=crypto.createHash('sha256');
        const chunk=256*1024;
        for (let i=0;i<bytes.length;i+=chunk) {
            if (i) await yieldTurn();
            hash.update(bytes.subarray(i,i+chunk));
        }
        return hash.digest('hex');
    });
}
function writeNew(file, bytes, created) {
    return limited(async()=>{
        const handle=await fs.promises.open(file,'wx',0o600);
        try { created?.(); await handle.writeFile(bytes); await handle.sync(); }
        finally { await handle.close(); }
    });
}
function fileDigest(file) {
    return limited(async()=>{
        const handle=await fs.promises.open(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
        try {
            const before=await handle.stat();
            if(!before.isFile()) throw new Error('UNSAFE_STAGED_ATTACHMENT_FILE');
            const hash=crypto.createHash('sha256');
            for await (const chunk of handle.createReadStream({autoClose:false})) hash.update(chunk);
            const stat=await fs.promises.lstat(file);
            if (!stat.isFile() || ['dev','ino','size','mtimeMs'].some(key=>stat[key]!==before[key])) throw new Error('STAGED_ATTACHMENT_CHANGED_DURING_HASH');
            return {stat,sha256:hash.digest('hex')};
        } finally { await handle.close(); }
    });
}
module.exports={limited,digest,writeNew,fileDigest};
