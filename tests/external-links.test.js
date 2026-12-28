/**
 * External HTTP link helper tests.
 * Run: node tests/external-links.test.js
 */

const ExternalLinks = require('../extension/shared/js/external-links.js');

let passed = 0;
let failed = 0;

function assert(desc, condition) {
    if (condition) {
        passed++;
        console.log(`  PASS ${desc}`);
    } else {
        failed++;
        console.log(`  FAIL ${desc}`);
    }
}

function assertEqual(desc, got, expected) {
    assert(`${desc} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(got)})`, JSON.stringify(got) === JSON.stringify(expected));
}

console.log('\nTimeWhere external link helper tests\n' + '='.repeat(44));

assertEqual('normalize accepts https URL', ExternalLinks.normalizeHttpUrl('https://example.invalid/path?q=1'), 'https://example.invalid/path?q=1');
assertEqual('normalize accepts http URL', ExternalLinks.normalizeHttpUrl('http://example.invalid'), 'http://example.invalid/');
assertEqual('normalize rejects javascript URL', ExternalLinks.normalizeHttpUrl('javascript:alert(1)'), null);
assertEqual('normalize rejects file URL', ExternalLinks.normalizeHttpUrl('file:///tmp/private'), null);
assertEqual('normalize trims trailing punctuation', ExternalLinks.normalizeHttpUrl('https://example.invalid/path).'), 'https://example.invalid/path');

const extracted = ExternalLinks.extractHttpLinks(`
    See https://one.example.invalid/a, then http://two.example.invalid/b).
    Ignore javascript:alert(1), file:///tmp/a, and duplicate https://one.example.invalid/a
`);
assertEqual('extract returns unique http/https links in order', extracted, [
    'https://one.example.invalid/a',
    'http://two.example.invalid/b'
]);

const rendered = ExternalLinks.renderExternalLinkList('Open https://example.invalid/?a=1&b=2 <img src=x onerror=alert(1)>');
assert('render outputs external link buttons', rendered.includes('data-action="open-external-link"') && rendered.includes('external-link-item'));
assert('render escapes URL attributes and text', rendered.includes('a=1&amp;b=2') && !rendered.includes('<img'));
assert('render returns empty string when no supported links exist', ExternalLinks.renderExternalLinkList('no links javascript:alert(1)') === '');

// 执行真实卡片渲染，验证链接入口与详情区域分离以及备注安全性。
const fs = require('fs');
const vm = require('vm');
const popupSource = fs.readFileSync(require('path').join(__dirname, '../extension/popup/popup.js'), 'utf8');
const cardSource = popupSource.slice(popupSource.indexOf('function renderCurrentTaskCard('), popupSource.indexOf('function getPopupTaskStatusLabel('));
const escape = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const context = vm.createContext({
    TimeWhereDB: {}, formatDateISO: () => '2026-10-15', formatDate: value => value,
    priorityLabel: () => '普通', priorityClass: () => 'medium', escapeHTML: escape, escapeAttribute: escape,
    getPopupTaskStatusLabel: () => ({ text: '未开始', className: 'not-started' }),
    renderPopupTaskChecklist: () => '', findPartialCompletionGroup: () => null,
    renderPartialCompleteRatioBody: () => '', renderPartialCompleteChecklistBody: () => '',
    renderTaskNotesExternalLinks: ExternalLinks.renderExternalLinkList
});
vm.runInContext(cardSource, context);
const card = context.renderCurrentTaskCard({ id: 'demo', notes: '<a href="https://example.invalid/task.html">作业</a><img src=x onerror=alert(1)>' }, 0);
assert('卡片直接显示 HTML 备注中的网页链接', card.includes('data-url="https://example.invalid/task.html"'));
assert('网页链接位于详情点击区域之外', card.indexOf('data-action="open-external-link"') < card.indexOf('class="task-detail-open-zone"'));
assert('HTML 备注保持转义，不执行原始标签', !card.includes('<a href=') && !card.includes('<img src=x'));
assert('兼容 description 备注', context.renderCurrentTaskCard({ id: 'demo', description: 'https://example.invalid/homework' }, 0).includes('data-url="https://example.invalid/homework"'));
assert('无链接的备注不显示链接区域', !context.renderCurrentTaskCard({ id: 'demo', notes: '普通备注 javascript:alert(1)' }, 0).includes('current-task-note-links'));

async function verifyCardLinkClick() {
    let openedUrl = null;
    let openedDetail = false;
    let prevented = false;
    let stopped = false;
    context.runPopupAction = async (_control, action) => action();
    context.openTaskNotesExternalLink = async button => { openedUrl = button.dataset.url; };
    context.openCurrentTaskDetailModal = async () => { openedDetail = true; };
    const handlerSource = popupSource.slice(popupSource.indexOf('async function handleTaskActionClick('), popupSource.indexOf('async function handlePopupDelegatedChange('));
    vm.runInContext(handlerSource, context);
    await context.handleTaskActionClick({
        target: { closest: () => ({ dataset: { action: 'open-external-link', url: 'https://example.invalid/task.html' } }) },
        preventDefault: () => { prevented = true; }, stopPropagation: () => { stopped = true; }
    });
    assert('点击网页链接直接跳转且不打开详情', openedUrl === 'https://example.invalid/task.html' && !openedDetail);
    assert('链接点击阻止默认行为与冒泡', prevented && stopped);
    console.log('\n' + '='.repeat(44));
    console.log(`Total: ${passed + failed} checks   PASS ${passed}   ${failed > 0 ? 'FAIL' : 'PASS'} ${failed}`);
    if (failed > 0) process.exit(1);
}
verifyCardLinkClick().catch(error => { console.error(error); process.exit(1); });
