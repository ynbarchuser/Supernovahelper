// Instant commands: handled with no model, so they cost no RAM at all.
const UNIT = '(s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?)';
const NUM = '(\\d+(?:\\.\\d+)?)';
const toSeconds = (n, u) => Math.round(Number(n) * (u[0] === 'h' ? 3600 : u[0] === 'm' ? 60 : 1));
const rx = s => new RegExp(s, 'i');

export function parseCommand(input) {
    const t = input.trim().replace(/[.!?]+$/, '')
        .replace(/^(?:(?:hey )?supernova[, ]+)?(?:(?:can|could|will) (?:you|u) )?(?:(?:please|pls|plz) )?/i, '')
        .replace(/ (?:please|pls|plz)$/i, '');
    let m;

    if (/^(stop|stop (it|everything|the bot|bot))$/i.test(t))
        return {cmd: 'stop'};
    if (/^cancel (the |my |all )?(timers?|shut ?down|restart|reboot|reminders?)$/i.test(t))
        return {cmd: 'cancel_timer'};

    const power = '(shut ?down|power ?off|turn off|restart|reboot|suspend|sleep|log ?out)';
    m = t.match(rx(`^${power}(?: (?:the |my )?(?:pc|computer|laptop|system))? (?:in|after) ${NUM} ?${UNIT}$`));
    if (m) {
        const w = m[1].toLowerCase().replace(' ', '');
        const action = /restart|reboot/.test(w) ? 'reboot' : /suspend|sleep/.test(w) ? 'suspend'
            : w === 'logout' ? 'logout' : 'shutdown';
        return {cmd: 'timer', seconds: toSeconds(m[2], m[3]), action};
    }

    m = t.match(rx(`^(?:set (?:a |me a )?)?timer (?:for )?${NUM} ?${UNIT}$`))
        || t.match(rx(`^(?:set (?:a |me a )?)?${NUM} ?${UNIT} timer$`));
    if (m)
        return {cmd: 'timer', seconds: toSeconds(m[1], m[2]), action: 'notify', label: 'Timer'};

    m = t.match(rx(`^remind me in ${NUM} ?${UNIT} (?:to )?(.+)$`));
    if (m)
        return {cmd: 'timer', seconds: toSeconds(m[1], m[2]), action: 'notify', label: m[3]};
    m = t.match(rx(`^remind me (?:to )?(.+) in ${NUM} ?${UNIT}$`));
    if (m)
        return {cmd: 'timer', seconds: toSeconds(m[2], m[3]), action: 'notify', label: m[1]};

    m = t.match(rx(`^(?:start |run )?(?:(?:a|an|the) )?(?:(?:minecraft|mc) )?(afk|mine|mining|attack|walk|use|strip ?mine) ?bot(?: for ${NUM} ?${UNIT})?$`));
    if (m) {
        const kind = m[1].toLowerCase().replace(' ', '').replace('mining', 'mine');
        return {cmd: 'bot', kind, minutes: m[2] ? toSeconds(m[2], m[3]) / 60 : 10};
    }

    m = t.match(/^(?:open|launch|start) (.{2,40})$/i);
    if (m)
        return {cmd: 'open_app', name: m[1]};
    return null;
}
