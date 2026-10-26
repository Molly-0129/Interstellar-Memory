import { clone } from './model.js';

// Standard extension prompt slots are read as source material, never rewritten or re-registered.
export async function readExternalMemory(context, handle, bai = globalThis.STBaiBaiBook) {
    const result = [];
    for (const [source, prompt] of Object.entries(context.extensionPrompts ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
        if (!prompt || typeof prompt.value !== 'string' || !prompt.value.trim() ||
            ![0, 1, 2].includes(prompt.position)) continue;
        if (typeof prompt.filter === 'function' && !await prompt.filter()) continue;
        const text = typeof context.substituteParams === 'function' ? context.substituteParams(prompt.value) : prompt.value;
        if (typeof text !== 'string') throw new Error('扩展记忆槽返回了无效文本：' + source);
        if (text.trim()) result.push({ source, text, position: prompt.position, depth: prompt.depth ?? null, role: prompt.role ?? null });
    }
    // Older BaiBaiBook versions still work through the standard slots above.
    // API v1 can also read saved memory when the old engine's injection has been switched off.
    const hasHistory = result.some(item => ['baibai_book_memory', 'baibai_book_memory_history'].includes(item.source));
    const hasState = result.some(item => ['baibai_book_memory', 'baibai_book_memory_state'].includes(item.source));
    if (bai?.apiVersion === 1 && typeof bai.getSnapshot === 'function' && (!hasHistory || !hasState)) {
        const snapshot = await bai.getSnapshot();
        if (snapshot?.chat?.id !== handle.chatId || (snapshot.chat.groupId || null) !== (handle.groupId || null)) {
            throw new Error('柏宝书记忆不属于当前聊天，已停止读取。');
        }
        if (!hasHistory && typeof bai.getHistory === 'function') {
            const history = await bai.getHistory({ before: handle.chat.length });
            if (history?.relativeText || history?.text) result.push({ source: '柏宝书公开历史',
                text: history.relativeText || history.text, coverage: clone(history.coverage ?? null) });
        }
        if (!hasState) result.push({ source: '柏宝书公开状态', text: JSON.stringify(snapshot),
            coverage: clone(snapshot.coverage ?? null) });
    }
    return result;
}
