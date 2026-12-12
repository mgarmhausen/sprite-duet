import {LiveClient} from './live-client.js';
import {translate} from './i18n.js';
import {applyEditorFixes} from './editor-fixes.js';

const $ = selector => document.querySelector(selector);
const languageKey = 'sprite-duet-language';
const nicknameKey = 'sprite-duet-name';
const resumeKey = 'sprite-duet-resume-room';
const room = location.pathname.match(/^\/room\/([a-zA-Z0-9_-]{24})$/)?.[1];
const preferredLanguage = navigator.languages?.[0] || navigator.language;
const storedLanguage = localStorage.getItem(languageKey);
let language = ['de', 'en'].includes(storedLanguage) ? storedLanguage : preferredLanguage?.toLowerCase().split('-')[0] === 'de' ? 'de' : 'en';
let joinedName;
// The project's title as stored in the room; null until it is renamed, which shows a default in each language.
let projectTitle = null;
const t = (key, values) => translate(language, key, values);
const shownTitle = () => projectTitle || t('projectTitle');

function renderTitle() {
    document.title = `SpriteDuet · ${room ? shownTitle() : t('tagline')}`;
    const input = $('#project-title');
    if (document.activeElement !== input) input.value = shownTitle();
}

function renderLanguage() {
    document.documentElement.lang = language;
    renderTitle();
    for (const element of document.querySelectorAll('[data-text]')) element.textContent = t(element.dataset.text);
    for (const [data, attribute] of [['placeholder', 'placeholder'], ['label', 'aria-label'], ['title', 'title']]) {
        for (const element of document.querySelectorAll(`[data-${data}]`)) element.setAttribute(attribute, t(element.dataset[data]));
    }
    for (const select of document.querySelectorAll('[data-language]')) select.value = language;
    for (const link of document.querySelectorAll('a[href^="/source"]')) link.href = `/source?lang=${language}`;
}

for (const select of document.querySelectorAll('[data-language]')) {
    select.addEventListener('change', async () => {
        language = select.value;
        localStorage.setItem(languageKey, language);
        if (joinedName) {
            select.disabled = true;
            await window.spriteDuet?.client?.queue;
            sessionStorage.setItem(resumeKey, room);
            location.reload();
        } else renderLanguage();
    });
}
renderLanguage();

let toastTimer;
const toast = message => {
    $('#toast').textContent = message;
    $('#toast').hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {$('#toast').hidden = true;}, 4500);
};
if (!room) {
    $('#landing').hidden = false;
    $('#create-room').addEventListener('click', async () => {
        const button = $('#create-room');
        button.disabled = true;
        try {
            const response = await fetch('/api/rooms', {method: 'POST'});
            if (!response.ok) throw new Error(t(response.status === 429 ? 'tooManyRooms' : 'createFailed'));
            const data = await response.json();
            location.href = data.path;
        } catch (error) {toast(error.message); button.disabled = false;}
    });
} else {
    document.body.classList.add('in-studio');
    $('#studio').hidden = false;
    const dialog = $('#join-dialog');
    const resume = sessionStorage.getItem(resumeKey) === room;
    sessionStorage.removeItem(resumeKey);
    const savedName = sessionStorage.getItem(nicknameKey);
    const inviteName = new URL(location.href).searchParams.get('name');
    $('#nickname').value = (resume ? savedName : inviteName || savedName) || '';
    if (resume && $('#nickname').value.trim()) startJoining($('#nickname').value.trim());
    else dialog.showModal();
    dialog.addEventListener('cancel', event => event.preventDefault());
    $('#join-form').addEventListener('submit', event => {
        event.preventDefault();
        const name = $('#nickname').value.trim();
        if (name && !joinedName) startJoining(name);
    });
}

async function startJoining(name) {
    joinedName = name;
    sessionStorage.setItem(nicknameKey, name);
    $('#join-dialog').close();
    try {await boot(name);} catch (error) {
        console.error(error);
        const title = document.createElement('strong');
        title.textContent = t('editorFailed');
        const hint = document.createElement('span');
        hint.textContent = t('editorBuild');
        $('#loading').replaceChildren(title, hint);
    }
}

async function boot(name) {
    const mounted = new Promise(resolve => window.addEventListener('scratch-live-workspace', event => resolve(event.detail), {once: true}));
    await new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = '/editor/scratch-gui-standalone.js';
        script.onload = resolve;
        script.onerror = () => reject(new Error(t('editorFailed')));
        document.head.appendChild(script);
    });
    const GUI = window.GUI;
    GUI.setAppElement($('#scratch-root'));
    const state = new GUI.EditorState({locale: language});
    const gui = GUI.createStandaloneRoot(state, $('#scratch-root'));
    let loaded;
    const projectReady = new Promise(resolve => {loaded = resolve;});
    gui.render({
        projectId: '0',
        basePath: '/editor/',
        menuBarHidden: true,
        canSave: false,
        canEditTitle: false,
        backpackVisible: false,
        showComingSoon: false,
        showTelemetryModal: false,
        onProjectLoaded: () => loaded()
    });
    const [{workspace, ScratchBlocks, vm}] = await Promise.all([mounted, projectReady]);
    applyEditorFixes(ScratchBlocks);
    const client = new LiveClient({
        room, name, vm, workspace, Blockly: ScratchBlocks, toast, t,
        onStatus(text, online = true) {
            const status = $('#save-status');
            status.replaceChildren();
            const dot = document.createElement('span');
            dot.className = 'status-dot';
            if (!online) dot.style.background = '#d6a13b';
            status.append(dot, document.createTextNode(text));
        },
        onActivity(text) {$('#activity').textContent = text;},
        onTitle(title) {
            projectTitle = title;
            renderTitle();
        },
        onFollowChange(following) {
            $('#follow').classList.toggle('active', following);
            $('#follow').textContent = t(following ? 'unfollow' : 'follow');
        },
        onParticipants(people, ownId) {
            $('#participants').replaceChildren();
            for (const person of people) {
                const pill = document.createElement('span');
                pill.className = 'person';
                pill.style.setProperty('--person-color', person.color);
                const dot = document.createElement('span');
                dot.className = 'person-dot';
                pill.append(dot, document.createTextNode(person.id === ownId ? `${person.name} (${t('you')})` : person.name));
                $('#participants').appendChild(pill);
            }
            $('#follow').hidden = people.length < 2;
        }
    });
    window.spriteDuet = {vm, workspace, Blockly: ScratchBlocks, state, client};
    client.connect();
    $('#invite').addEventListener('click', async () => {
        const invitation = `${location.origin}/room/${room}`;
        try {await navigator.clipboard.writeText(invitation); toast(t('inviteCopied'));}
        catch {
            const input = document.createElement('input');
            input.value = invitation;
            $('#activity').replaceChildren(document.createTextNode(`${t('shareLink')} `), input);
            input.select();
        }
    });
    $('#download').addEventListener('click', async () => {
        if (!client.ready) return toast(t('waitConnection'));
        await client.queue;
        const blob = await vm.saveProjectSb3();
        const link = document.createElement('a');
        link.href = URL.createObjectURL(blob);
        link.download = `${shownTitle().replace(/[\\/:*?"<>|]/g, '_')}.sb3`;
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 1000);
        toast(t('exported'));
    });
    const titleInput = $('#project-title');
    let titleBefore;
    titleInput.addEventListener('focus', () => {titleBefore = titleInput.value;});
    titleInput.addEventListener('keydown', event => {
        if (event.key === 'Escape') titleInput.value = titleBefore;
        if (event.key === 'Enter' || event.key === 'Escape') titleInput.blur();
    });
    titleInput.addEventListener('blur', () => {
        const title = titleInput.value.trim();
        // Unchanged here: show the stored title, which the other person may have changed meanwhile.
        if (!title || title === titleBefore.trim() || !client.ready) return renderTitle();
        if (title !== shownTitle()) client.renameProject(title);
        renderTitle();
    });
    $('#import').addEventListener('click', () => {
        if (!client.ready) return toast(t('waitConnection'));
        $('#import-file').click();
    });
    // The file waiting for confirmation. The choice is read from the button that submits the dialog, which happens
    // during the click: the dialog's close event is queued and can arrive after the dialog was opened again.
    let chosenFile = null;
    const importDialog = $('#import-dialog');
    $('#import-file').addEventListener('change', () => {
        const file = $('#import-file').files[0];
        $('#import-file').value = '';
        if (!file) return;
        chosenFile = file;
        $('#import-text').textContent = t('importText', {name: file.name});
        importDialog.showModal();
    });
    importDialog.querySelector('form').addEventListener('submit', async event => {
        const file = chosenFile;
        chosenFile = null;
        if (!file || event.submitter?.value !== 'load') return;
        $('#import').disabled = true;
        try {await client.importProject(file);} finally {$('#import').disabled = false;}
    });
    $('#follow').addEventListener('click', () => {
        client.setFollowing(!client.following);
    });
}
