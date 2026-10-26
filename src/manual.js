import { digest, isSummary, projection } from './model.js';
import { parseResult, SUMMARY_TAGS } from './schema.js';

// Stable before/after plugin IDs are assigned; floor ranges remain reviewable until adoption.
export async function manualFingerprint(chat) {
    return digest(chat.map(message => { const { id, ...content } = projection(message);
        return { ...content, hidden: !!message.is_system }; }));
}
export function scanTaggedSummaries(chat, yaml, activeId = null) {
    const activeIndex = activeId ? chat.findIndex(message => message.extra?.interstellar_memory?.id === activeId) : -1;
    const candidates = [], invalid = [];
    for (let index = 0; index < chat.length; index++) {
        const message = chat[index];
        if (message.is_system || isSummary(message) || typeof message.mes !== 'string' ||
            message.extra?.tool_invocations?.length) continue;
        if (!/<星间(?:大总结|卷宗)>/.test(message.mes)) continue;
        try {
            const tags = [...message.mes.matchAll(/<星间(?:大总结|卷宗)>/g)];
            if (tags.length !== 1) throw new Error('消息内存在多个总结标签，无法确定接管对象。');
            const mode = message.mes.includes('<星间大总结>') ? 'ordinary' : 'archive';
            const name = SUMMARY_TAGS[mode];
            const start = message.mes.indexOf('<' + name + '>');
            const end = message.mes.indexOf('</' + name + '>', start);
            if (end < 0) throw new Error('总结标签尚未闭合。');
            const raw = message.mes.slice(start, end + name.length + 3);
            const parsed = parseResult(raw, mode, yaml);
            if (index <= activeIndex) throw new Error('该楼早于当前有效总结，不能直接接替。');
            candidates.push({ index, mode, raw: parsed.raw, document: parsed.document });
        } catch (error) { invalid.push({ index, error: error.message }); }
    }
    return { candidates, invalid };
}
