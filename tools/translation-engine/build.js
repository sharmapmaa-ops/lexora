/* Builds the two protected engines the server hands out after login:
 *   py/private/engine-translation.js   (window.__translationEngine)
 *   py/private/engine-ocr-azure.js     (window.__ocrAzureEngine)
 *   py/private/translation_prompts.json (prompt text, expanded by py/server.py)
 * from the full readable source (engine-translation.full.js, which contains the prompts and
 * must NEVER be served - the server only serves a few listed folders).
 *
 *   npm install && node build.js engine-translation.full.js ../../py/private
 *   (add --no-obfuscate to get readable output for debugging)
 */
const fs = require('fs'), path = require('path');
const acorn = require('acorn'), walk = require('acorn-walk');

const SRC = process.argv[2], OUT = process.argv[3];
const OBF = process.argv.indexOf('--no-obfuscate') === -1;
if (!SRC || !OUT) { console.error('usage: node build.js <full-source> <out-dir> [--no-obfuscate]'); process.exit(1); }
const src = fs.readFileSync(SRC, 'utf8');

// functions / variables whose text is prompt material -> minimum length of a literal to move to the server
const TARGETS = {
  v14BuildTranslationPrompt: 20, finalAgentRulesBlock: 20, TRANSLATION_DOMAIN_EXPERTS: 20, v14BuildReviewerPrompt: 20,
  buildGroupTranslationPrompt: 20, v18TranslationRuleLines: 20, dateAndDuplicateRuleLines: 20, buildGroupingPrompt: 20, buildTranslationSystemPrompt: 20,
  v14ClassifyTranslationDomain: 20, v14GenerateAndSaveDomainExpert: 100, translateRegionsV18: 100,
  callGroupTranslationOnce: 100, detectOcrLanguages: 100
};
const ast = acorn.parse(src, { ecmaVersion: 2022, ranges: true });
const iife = ast.body[0].expression.callee.body.body;
const scopes = [];
iife.forEach(function (n) {
  let name = null;
  if (n.type === 'FunctionDeclaration') name = n.id.name;
  else if (n.type === 'VariableDeclaration') name = n.declarations[0].id && n.declarations[0].id.name;
  if (name && TARGETS[name]) scopes.push({ name: name, start: n.start, end: n.end, min: TARGETS[name] });
});
const missing = Object.keys(TARGETS).filter(function (k) { return !scopes.some(function (s) { return s.name === k; }); });
if (missing.length) { console.error('target(s) not found: ' + missing.join(', ')); process.exit(1); }

const dict = {}, byText = {};
function tokenFor(text) {
  if (byText[text]) return byText[text];
  const id = 'p' + (Object.keys(dict).length + 1);
  dict[id] = text; byText[text] = id; return id;
}
function scopeOf(n) { return scopes.find(function (s) { return n.start >= s.start && n.end <= s.end; }); }
function skipContext(ancestors) {
  for (let i = ancestors.length - 2; i >= 0; i--) {
    const a = ancestors[i];
    if (a.type === 'CallExpression') {
      const c = a.callee;
      if (c.type === 'Identifier' && (c.name === 'log' || c.name === 'onLog')) return true;
      if (c.type === 'MemberExpression' && c.object.type === 'Identifier' && c.object.name === 'console') return true;
    }
    if (a.type === 'NewExpression' && a.callee.type === 'Identifier' && /Error$/.test(a.callee.name)) return true;
    if (a.type === 'ThrowStatement') return true;
    if (/Statement$|Declaration$/.test(a.type) && a.type !== 'ExpressionStatement' && a.type !== 'VariableDeclaration' && a.type !== 'ReturnStatement') break;
  }
  return false;
}
const edits = [];
walk.ancestor(ast, {
  Literal: function (n, st, anc) {
    if (typeof n.value !== 'string') return;
    const sc = scopeOf(n); if (!sc || n.value.length < sc.min) return;
    const parent = anc[anc.length - 2];
    if (parent && parent.type === 'Property' && parent.key === n) return;
    if (skipContext(anc)) return;
    edits.push([n.start, n.end, "'@@S:" + tokenFor(n.value) + "@@'"]);
  },
  TemplateLiteral: function (n, st, anc) {
    const sc = scopeOf(n); if (!sc) return;
    const total = n.quasis.reduce(function (a, q) { return a + (q.value.cooked || '').length; }, 0);
    if (total < sc.min) return;
    if (skipContext(anc)) return;
    n.quasis.forEach(function (q) {
      const t = q.value.cooked;
      if (t && t.length >= 4) edits.push([q.start, q.end, '@@S:' + tokenFor(t) + '@@']);
    });
  }
});
edits.sort(function (a, b) { return b[0] - a[0]; });
let out = src;
edits.forEach(function (e) { out = out.slice(0, e[0]) + e[2] + out.slice(e[1]); });
fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, 'translation_prompts.json'), JSON.stringify(dict));

const EXPORT_RE = /\/\*@EXPORT:translation\*\/[\s\S]*?\/\*@END\*\//;
if (!EXPORT_RE.test(out)) { console.error('export markers not found'); process.exit(1); }
const variants = {
  'engine-translation.js': out,
  'engine-ocr-azure.js': out.replace(EXPORT_RE, 'window.__ocrAzureEngine = { ocrDocument: ocrDocument, setVisionAuthToken: setVisionAuthToken, abortVision: abortRun };')
};
Object.keys(variants).forEach(function (name) {
  let code = variants[name];
  if (OBF) {
    const JSO = require('javascript-obfuscator');
    code = JSO.obfuscate(code, {
      compact: true, target: 'browser', simplify: true, renameGlobals: false, identifierNamesGenerator: 'hexadecimal',
      controlFlowFlattening: false, deadCodeInjection: false, selfDefending: false, debugProtection: false,
      stringArray: true, stringArrayThreshold: 0.8, stringArrayEncoding: ['base64'], stringArrayWrappersCount: 2,
      stringArrayRotate: true, stringArrayShuffle: true, splitStrings: false, transformObjectKeys: false,
      numbersToExpressions: false, unicodeEscapeSequence: false, sourceMap: false
    }).getObfuscatedCode();
  }
  fs.writeFileSync(path.join(OUT, name), code);
});
console.log('prompt pieces moved to the server: ' + Object.keys(dict).length + ' (' + Object.values(dict).reduce(function (a, t) { return a + t.length; }, 0) + ' chars)');
Object.keys(variants).forEach(function (n) { console.log(n + ': ' + fs.statSync(path.join(OUT, n)).size + ' bytes'); });
