const NETEASE_IMAP_HOSTS = new Set(['imap.163.com', 'imap.126.com', 'imap.yeah.net']);
const CLIENT_ID = Object.freeze({ name: 'MailFlow', version: '2.0.0', vendor: 'MailFlow' });
const COMMAND_TIMEOUT_MS = 10000;

function runImapCommand(connection, command, execute, timeoutMs = COMMAND_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (error, value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            connection.removeListener('error', onError);
            connection.removeListener('close', onClose);
            if (error) reject(error);
            else resolve(value);
        };
        const onError = error => finish(error);
        const onClose = () => finish(new Error(`IMAP connection closed during ${command}`));
        const timer = setTimeout(() => {
            finish(new Error(`IMAP ${command} timed out after ${timeoutMs}ms`));
            connection.imap.destroy();
        }, timeoutMs);
        connection.once('error', onError);
        connection.once('close', onClose);
        try {
            execute(finish);
        } catch (error) {
            finish(error);
        }
    });
}

async function identifyImapClient(connection, host, timeoutMs) {
    if (!NETEASE_IMAP_HOSTS.has(String(host).trim().toLowerCase())) return;
    // NetEase accepts LOGIN but rejects mailbox access until the client sends ID.
    await runImapCommand(connection, 'ID', callback => {
        connection.imap.id(CLIENT_ID, callback);
    }, timeoutMs);
}

async function verifyInboxAccess(connection, timeoutMs) {
    return runImapCommand(connection, 'EXAMINE INBOX', callback => {
        connection.imap.openBox('INBOX', true, callback);
    }, timeoutMs);
}

module.exports = { identifyImapClient, verifyInboxAccess };
