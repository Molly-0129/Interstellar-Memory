import { readExternalMemory } from './external.js';
import { KEY, clone, digest, projection, tag, uuid } from './model.js';

// Internal endpoints are isolated here; supported contracts are recorded in docs/compatibility.md.
export function generationStateFrom(core) {
    if (typeof core.isGenerating === 'function') return () => !!core.isGenerating();
    // 1.14 exports a live flag instead of the later isGenerating helper.
    // Read it on every call; copying its initial value would leave stale state.
    if (typeof core.is_send_press === 'boolean') return () => core.is_send_press;
    return undefined;
}

export function compatibilityIssues(context, libs) {
    const missing = ['generateRaw', 'getTokenCountAsync', 'saveChat', 'getRequestHeaders',
        'Popup', 'printMessages', 'openCharacterChat'].filter(key => typeof context[key] !== 'function');
    if (context.POPUP_TYPE?.DISPLAY === undefined) missing.push('POPUP_TYPE.DISPLAY');
    if (typeof context.Popup?.show?.confirm !== 'function') missing.push('Popup.show.confirm');
    for (const key of ['on', 'emit', 'removeListener']) {
        if (typeof context.eventSource?.[key] !== 'function') missing.push('eventSource.' + key);
    }
    for (const key of ['APP_READY', 'CHAT_CHANGED', 'MESSAGE_SENT', 'MESSAGE_RECEIVED',
        'MESSAGE_EDITED', 'MESSAGE_DELETED', 'MESSAGE_SWIPED', 'GENERATION_ENDED', 'GENERATION_STOPPED']) {
        if (!context.eventTypes?.[key]) missing.push('eventTypes.' + key);
    }
    if (typeof libs?.yaml?.parseDocument !== 'function') missing.push('yaml.parseDocument');
    return missing;
}
export class TavernAdapter {
    constructor(getContext = () => globalThis.SillyTavern.getContext(), fetcher = (...args) => fetch(...args), regexLoader = () => import('/scripts/extensions/regex/engine.js')) {
        this.getContext = getContext;
        this.fetcher = fetcher;
        this.regexLoader = regexLoader;
    }
    context() { return this.getContext(); }
    capture() {
        const c = this.context();
        if (c.groupId) throw new Error('首版仅支持单角色聊天，群聊尚未开放。');
        const character = c.characters?.[c.characterId];
        const chatId = c.getCurrentChatId?.() ?? c.chatId;
        if (!chatId || (!c.groupId && !character?.avatar)) throw new Error('请先打开已保存的角色聊天。');
        return { chatId, groupId: c.groupId || null, avatar: character?.avatar, name: character?.name,
            key: c.groupId ? 'group:' + c.groupId + ':' + chatId : 'solo:' + character.avatar + ':' + chatId,
            chat: c.chat, metadata: c.chatMetadata };
    }
    assertCurrent(handle) {
        const now = this.capture();
        if (now.key !== handle.key || now.chat !== handle.chat || now.metadata !== handle.metadata) throw new Error('聊天已切换，停止提交本次任务。');
    }
    async connectNativeGenerationState() {
        // isGenerating is exported by core but not included in getContext().
        // Load it lazily so the adapter remains testable outside the browser.
        try {
            const core = await import('/script.js');
            this.nativeIsGenerating = generationStateFrom(core);
        } catch { /* Older forks fall back to their actual UI/stream state. */ }
    }
    activeStream() {
        const stream = this.context().streamingProcessor;
        return !!stream && stream.isFinished !== true && stream.isStopped !== true;
    }
    nativeBusy() { return typeof this.nativeIsGenerating === 'function' && !!this.nativeIsGenerating(); }
    busy() {
        // GENERATION_STARTED also fires for dry runs and aborted commands; never latch it.
        return this.nativeBusy() || globalThis.document?.body?.dataset.generating === 'true' || this.activeStream();
    }
    async read(handle, name = handle.chatId) {
        const group = !!handle.groupId;
        const response = await this.fetcher(group ? '/api/chats/group/get' : '/api/chats/get', {
            method: 'POST', headers: this.context().getRequestHeaders(), cache: 'no-store',
            body: JSON.stringify(group ? { id: name } : { ch_name: handle.name, file_name: name, avatar_url: handle.avatar }),
        });
        if (!response.ok) throw new Error('读取服务器聊天失败：' + response.status);
        const data = await response.json();
        if (!Array.isArray(data) || !data[0]?.chat_metadata) throw new Error('服务器未返回可验证的聊天检查点。');
        return { metadata: data[0].chat_metadata, chat: data.slice(1) };
    }
    async critical(data) {
        return digest({ state: data.metadata[KEY] ?? null, chat: data.chat.map(m => ({
            ...projection(m), hidden: !!m.is_system, data: tag(m) ?? null,
        })) });
    }
    async saveVerified(handle) {
        this.assertCurrent(handle);
        const expected = await this.critical(handle);
        await this.context().saveChat();
        this.assertCurrent(handle);
        const remote = await this.read(handle);
        this.assertCurrent(handle);
        if (await this.critical(remote) !== expected) throw new Error('服务器读回与本次保存不一致，已停止隐藏。请检查连接或其他标签页。');
    }
    async checkpoint(handle, operation) {
        this.assertCurrent(handle);
        const name = handle.chatId + ' - INTERSTELLAR ' + operation;
        const metadata = clone(handle.metadata);
        metadata.main_chat = handle.chatId;
        metadata.integrity = uuid();
        const payload = [{ chat_metadata: metadata, user_name: 'unused', character_name: 'unused' }, ...clone(handle.chat)];
        const response = await this.fetcher(handle.groupId ? '/api/chats/group/save' : '/api/chats/save', {
            method: 'POST', headers: this.context().getRequestHeaders(),
            body: JSON.stringify(handle.groupId ? { id: name, chat: payload } :
                { ch_name: handle.name, file_name: name, avatar_url: handle.avatar, chat: payload }),
        });
        if (!response.ok) throw new Error('检查点保存失败，未发起总结。');
        const saved = await this.read(handle, name);
        this.assertCurrent(handle);
        if (await this.critical(saved) !== await this.critical({ metadata, chat: handle.chat })) throw new Error('检查点未通过服务器读回验证。');
        return name;
    }
    materials() {
        const c = this.context();
        const card = c.characters?.[c.characterId];
        const data = card?.data ?? card ?? {};
        return { name: card?.name ?? data.name ?? '', description: data.description ?? '', personality: data.personality ?? '', scenario: data.scenario ?? '' };
    }
    async promptMessages(chat, messages, settings) {
        if (!settings.usePromptRegex) return messages.map(message => ({ message, text: message.mes }));
        if (!messages.length) return [];
        let regex;
        try {
            this.regexModule ??= await this.regexLoader();
            regex = this.regexModule;
            if (typeof regex.getRegexedString !== 'function' ||
                regex.regex_placement?.USER_INPUT === undefined || regex.regex_placement?.AI_OUTPUT === undefined) {
                throw new Error('正则接口不完整');
            }
        } catch (error) {
            throw new Error('无法加载酒馆发送正则：' + error.message + '。可在设置中关闭“按发送正则读取楼层”后读取原文。');
        }
        // Match normal Generate depth, including the active summary and supported tool messages.
        // Resolve the native module once, but let it read the currently active scripts on every call.
        const canUseTools = this.context().isToolCallingSupported?.() ?? false;
        const core = chat.filter(message => !message.is_system ||
            (canUseTools && Array.isArray(message.extra?.tool_invocations)));
        const indices = new Map(core.map((message, index) => [message, index]));
        return messages.map(message => {
            const index = indices.get(message);
            if (index === undefined) throw new Error('总结来源不在当前可发送楼层中，已停止整理。');
            const placement = message.is_user ? regex.regex_placement.USER_INPUT : regex.regex_placement.AI_OUTPUT;
            const text = regex.getRegexedString(message.mes, placement, { isPrompt: true, depth: core.length - index - 1 });
            if (typeof text !== 'string') throw new Error('酒馆正则返回了无效结果，原文未改动。');
            return { message, text };
        });
    }
    async externalMemory(settings) {
        if (!settings.includeExternalMemory) return [];
        const handle = this.capture();
        const sources = await readExternalMemory(this.context(), handle);
        this.assertCurrent(handle);
        return sources;
    }
    async tokens(text) {
        const count = await this.context().getTokenCountAsync(text);
        if (!Number.isFinite(count) || count < 0 || (text.trim() && count === 0)) throw new Error('Token 统计失败。');
        return count;
    }
    capacity(settings) {
        const c = this.context();
        return settings.contextLimit || (c.mainApi === 'openai' ? Number(c.chatCompletionSettings?.openai_max_context) : Number(c.maxContext));
    }
    yaml() { return globalThis.SillyTavern?.libs?.yaml; }
    async generate(request, settings) {
        const args = { systemPrompt: request.systemPrompt, prompt: request.prompt,
            responseLength: settings.responseTokens, trimNames: false };
        return this.context().generateRaw(args);
    }
    lock() {
        this.context().deactivateSendButtons?.();
        const input = globalThis.document?.getElementById('send_textarea');
        const previous = input?.disabled;
        if (input) input.disabled = true;
        return () => {
            if (input?.isConnected) input.disabled = previous;
            if (!this.nativeBusy() && !this.activeStream()) this.context().activateSendButtons?.();
        };
    }
    async refresh() {
        const c = this.context();
        if (typeof c.printMessages === 'function') {
            // clearChat also clears other extensions' prompts; only rebuild visible messages.
            globalThis.document?.querySelectorAll('#chat > .mes, #chat > #show_more_messages').forEach(node => node.remove());
            await c.printMessages();
        }
    }
    notify(text, error = false) {
        if (globalThis.toastr) globalThis.toastr[error ? 'error' : 'info'](text, '星间记忆');
    }
    async openCheckpoint(name) {
        const c = this.context();
        if (c.groupId) {
            throw new Error('群聊检查点已保存为独立聊天，请在该群组的聊天管理中打开：' + name);
        }
        await c.openCharacterChat(name);
    }
}
