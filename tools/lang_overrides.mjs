// lang_overrides.mjs - the hand-maintained half of languages.json (the other half is GitHub Linguist's data).
// Everything here is plain data.  Patterns MUST follow the portable regex contract (see build_languages.mjs):
//   ASCII only, no named groups, no inline flags, no \A \z \h, no possessive quantifiers, fixed-width lookbehind only.
//   A pattern is "regex" or ["regex", "i"].  They are always compiled multiline, so ^ and $ are LINE anchors.

// Order decides the DEFAULT language of an ambiguous extension when no content rule fires (earlier wins).
export const PRIORITY = [
  'Python', 'JavaScript', 'TypeScript', 'TSX', 'Java', 'C', 'C++', 'C#', 'Go', 'Rust', 'Ruby', 'PHP', 'Swift', 'Kotlin',
  'Objective-C', 'Objective-C++', 'Shell', 'HTML', 'CSS', 'SCSS', 'Less', 'SQL', 'R', 'Scala', 'Perl', 'Lua', 'Dart', 'Haskell',
  'Elixir', 'Erlang', 'Clojure', 'Julia', 'PowerShell', 'Batchfile', 'Markdown', 'JSON', 'YAML', 'XML', 'TOML', 'Java Properties',
  'INI', 'Text', 'TeX', 'Makefile', 'Dockerfile', 'CMake', 'Groovy', 'Visual Basic .NET', 'F#', 'OCaml', 'Scheme', 'Common Lisp',
  'Emacs Lisp', 'Fortran', 'Assembly', 'Unix Assembly', 'Pascal', 'D', 'Verilog', 'SystemVerilog', 'VHDL', 'Prolog', 'MATLAB',
  'Zig', 'Nim', 'Crystal', 'GLSL', 'HLSL', 'Vim script', 'Vue', 'Svelte', 'GraphQL', 'Protocol Buffer', 'HCL', 'Nix', 'Solidity',
  'CSV', 'TSV', 'Roff Manpage', 'Roff', 'Raku', 'Smalltalk', 'Tcl', 'Ada', 'COBOL', 'VBA', 'Visual Basic 6.0', 'BASIC', 'Puppet',
  'GDScript', 'Starlark', 'Nginx', 'ApacheConf', 'Jupyter Notebook', 'XML Property List', 'SubRip Text', 'vCard', 'AsciiDoc',
  'reStructuredText', 'Smarty', 'ActionScript', 'Forth', 'Standard ML', 'Yacc', 'Lex', 'M4', 'RPM Spec', 'Gnuplot', 'QMake',
  'SuperCollider', 'Wolfram Language', 'Modelica', 'G-code', 'Eiffel', 'Lean 4', 'Reason', 'ReScript', 'Mercury', 'Hack',
  'Cue Sheet', 'Kickstart', 'jq', 'Typst', 'Nushell', 'Odin', 'Mojo', 'Cairo', 'Q#', 'Pkl', 'FreeMarker', 'LiveScript', 'Rocq Prover',
];

// Linguist entries that only cause trouble in a personal file organizer (they claim .json/.yaml/... by content sniffing)
export const DROP_LANGUAGES = ['OASv2-json', 'OASv3-json', 'OASv2-yaml', 'OASv3-yaml', 'MiniYAML'];

// extension -> languages whose claim on it we ignore
export const DROP_EXT = {
  '.srt': ['SRecode Template'], '.vcf': ['TSV'], '.html': ['Ecmarkup'],
  '.md': ['GCC Machine Description'], '.txt': ['Adblock Filter List'],
};

// explicit default for an ambiguous extension where PRIORITY order would pick the wrong one
export const DEFAULT_EXT = {
  '.rpy': "Ren'Py", '.spec': 'RPM Spec', '.asc': 'Public Key', '.sch': 'KiCad Schematic', '.cue': 'Cue Sheet', '.g': 'G-code',
  '.pro': 'QMake', '.cls': 'TeX', '.sls': 'Salt', '.gml': 'Game Maker Language', '.mod': 'Modula-2', '.pkl': 'Pkl', '.nu': 'Nushell',
  '.s': 'Unix Assembly', '.asm': 'Assembly', '.pp': 'Puppet', '.bas': 'Visual Basic 6.0', '.lean': 'Lean 4', '.v': 'Verilog',
  '.plist': 'XML Property List', '.properties': 'Java Properties', '.sc': 'Scala', '.j': 'Objective-J', '.q': 'q', '.x': 'Linker Script',
  '.d': 'D', '.inc': 'PHP', '.frm': 'Visual Basic 6.0', '.typ': 'Typst', '.mojo': 'Mojo', '.res': 'ReScript', '.re': 'Reason',
  '.frag': 'GLSL', '.l': 'Lex', '.bb': 'BitBake', '.cgi': 'Perl', '.plt': 'Gnuplot',
  '.m': 'MATLAB',   // Linguist's Objective-C rule (@interface/@implementation/#import) is high-recall, so "no rule fired" means not Objective-C
  '.mm': 'Objective-C++', '.b': 'Brainfuck', '.bf': 'Brainfuck', '.shader': 'ShaderLab', '.fx': 'HLSL', '.tpl': 'Smarty',
};

// languages Linguist does not have (none needed yet; shape: { type, kind, hl?, extensions? })
export const EXTRA_LANGUAGES = {};
export const EXTRA_EXT = {};
export const EXTRA_FILENAMES = { dockerfile: 'Dockerfile', makefile: 'Makefile', '.env.local': 'Dotenv', '.env.example': 'Dotenv', hosts: 'Hosts File', HOSTS: 'Hosts File' };
export const EXTRA_INTERPRETERS = {};
export const EXTRA_ALIASES = { 'c++': 'C++', 'c#': 'C#', 'f#': 'F#', js: 'JavaScript', ts: 'TypeScript', py: 'Python', rb: 'Ruby', sh: 'Shell', md: 'Markdown', yml: 'YAML', objc: 'Objective-C', golang: 'Go', tf: 'HCL', terraform: 'HCL' };

// language -> Sift kind, where the Linguist type (programming/markup -> code, data -> data, prose -> text) is not what we want
export const KIND = {
  HTML: 'document', 'Rich Text Format': 'document', PostScript: 'document',
  CSV: 'spreadsheet', TSV: 'spreadsheet',
  SVG: 'image', 'X PixMap': 'image', 'X BitMap': 'image',
  'E-mail': 'email',
  'SubRip Text': 'text', WebVTT: 'text', Roff: 'text', 'Roff Manpage': 'text', Texinfo: 'text',
  'Wavefront Object': 'design', 'Wavefront Material': 'design', STL: 'design', 'G-code': 'design',
  'Adobe Font Metrics': 'font', 'Glyph Bitmap Distribution Format': 'font', 'Spline Font Database': 'font',
  'Jupyter Notebook': 'code', Diff: 'code', Dockerfile: 'code', Makefile: 'code', CMake: 'code',
  'Gettext Catalog': 'data', 'Public Key': 'data',
};

// language -> highlight.js grammar, where the automatic name/alias match fails or picks the wrong one (null = none)
export const HL = {
  Shell: 'bash', 'C++': 'cpp', 'C#': 'csharp', 'F#': 'fsharp', 'Objective-C': 'objectivec', 'Objective-C++': 'objectivec', HTML: 'xml', Vue: 'xml',
  Svelte: 'xml', SVG: 'xml', 'XML Property List': 'xml', TSX: 'typescript', 'JSON with Comments': 'json', 'JSON5': 'json',
  'Jupyter Notebook': 'json', TOML: 'ini', 'Git Config': 'ini', EditorConfig: 'ini', 'Java Properties': 'properties', Batchfile: 'dos',
  Assembly: 'x86asm', 'Unix Assembly': 'x86asm', 'Emacs Lisp': 'lisp', 'Common Lisp': 'lisp', 'Vim script': 'vim', TeX: 'latex',
  'Visual Basic .NET': 'vbnet', 'Visual Basic 6.0': 'vbnet', VBA: 'vbnet', 'Protocol Buffer': 'protobuf', SystemVerilog: 'verilog',
  PLpgSQL: 'pgsql', TSQL: 'sql', PLSQL: 'sql', SQLPL: 'sql', Text: null, Dotenv: 'bash', 'Ignore List': null, 'Rocq Prover': 'coq',
  Starlark: 'python', 'Roff Manpage': null, 'Pip Requirements': null,
};

// basename patterns tried after the exact-filename table: [pattern, language]
export const FILENAME_PATTERNS = [
  ['^[Dd]ockerfile[._-][A-Za-z0-9._-]+$', 'Dockerfile'],
  ['^[A-Za-z0-9._-]+\\.[Dd]ockerfile$', 'Dockerfile'],
  ['^(?:GNU)?[Mm]akefile\\.[A-Za-z0-9._-]+$', 'Makefile'],
  ['^\\.env\\.[A-Za-z0-9._-]+$', 'Dotenv'],
  ['^Jenkinsfile[._-][A-Za-z0-9._-]+$', 'Groovy'],
  ['^requirements[A-Za-z0-9._-]*\\.txt$', 'Pip Requirements'],
  ['^(?:README|LICEN[CS]E|COPYING|AUTHORS|CHANGELOG|NOTICE|TODO)$', 'Text'],
];

// Hand-written rule blocks that REPLACE Linguist's for that extension.  { language, any?, all?, none? } ; first match wins.
// (Linguist's own blocks for .h .m .pl .ts .v .sql .fs .pp .pro .d .cls .r .cs ... are converted automatically and kept.)
export const RULES = {
  // Linguist calls a comment-free key=value .properties file INI; in a personal file library it is nearly always Java/Gradle
  '.properties': [{ language: 'INI', any: ['^[ \\t]*\\[[^\\]\\n]+\\][ \\t]*$', '^[ \\t]*;'] }, { language: 'Java Properties' }],
  // Linguist has no block for .tsx: Qt Linguist/Tiled XML vs TypeScript JSX
  '.tsx': [{ language: 'XML', any: ['^[ \\t]*<\\?xml[ \\t]', '^[ \\t]*<tileset\\b'] }, { language: 'TSX' }],
  // Linguist leaves .rs (Rust / RenderScript / XML) to its classifier
  '.rs': [
    { language: 'XML', any: ['^[ \\t]*<\\?xml[ \\t]', '^[ \\t]*<RoutingSlip\\b'] },
    { language: 'RenderScript', any: ['^#pragma[ \\t]+(?:version|rs)\\b', '\\brs(?:GetElementAt|SetElementAt|ForEach|Debug)\\w*\\('] },
    { language: 'Rust' },
  ],
  '.mm': [{ language: 'XML', any: ['^[ \\t]*<\\?xml[ \\t]', '^[ \\t]*<map[ \\t>]'] }, { language: 'Objective-C++' }],
  '.rpy': [{ language: 'Python', any: ['^[ \\t]*(?:import|from)[ \\t]+twisted\\b', '^#![^\\n]*python'] }, { language: "Ren'Py" }],
  '.spec': [
    { language: 'RPM Spec', any: ['^(?:Name|Version|Release|Summary|License|BuildRequires|Requires)[ \\t]*:', '^%(?:description|prep|build|install|files|changelog)\\b'] },
    { language: 'Ruby', any: ['^[ \\t]*(?:describe|context|it)[ \\t(]+[\'"A-Z]', '^[ \\t]*require[ \\t]+[\'"]', '\\bGem::Specification\\b'] },
    { language: 'Python', any: ['^[ \\t]*(?:import|from)[ \\t]+\\w', '\\b(?:Analysis|PYZ|EXE|COLLECT)\\('] },
    { language: 'RPM Spec' },
  ],
};

// Hand-written rules APPENDED to Linguist's block for that extension (tried after Linguist's own patterns, before the default).
// These cover the common cases Linguist leaves to its Bayesian classifier.
export const EXTRA_RULES = {
  '.cls': [{ language: 'Apex', any: [['^[ \\t]*(?:@\\w+[ \\t]*)?(?:public|private|global)[ \\t]+(?:(?:with|without|inherited)[ \\t]+sharing[ \\t]+|virtual[ \\t]+|abstract[ \\t]+)*class[ \\t]+\\w+', 'i']] }],
  '.inc': [
    { language: 'C++', any: ['^[ \\t]*#[ \\t]*(?:include[ \\t]*["<]|ifndef|ifdef|define|pragma[ \\t]+once)', '^[ \\t]*(?:namespace|template|class)[ \\t]+\\w'] },
    { language: 'HTML', any: [['^[ \\t]*<(?:!doctype|html|div|table|span|ul|li|p|a|h[1-6])[ \\t>]', 'i']] },
    { language: 'SQL', any: [['^[ \\t]*(?:create|select|insert[ \\t]+into|update|drop|alter)[ \\t]+[^\\n]*;?[ \\t]*$', 'i']] },
  ],
  '.cfg': [{ language: 'HAProxy', all: [['^[ \\t]*(?:global|defaults|frontend|backend|listen)(?:[ \\t]+[\\w.:-]+)?[ \\t]*$'], ['^[ \\t]+(?:bind|server|option|timeout|balance|mode|log)[ \\t]']] }],
  '.vhost': [{ language: 'ApacheConf', any: [['^[ \\t]*<(?:VirtualHost|Directory|IfModule)\\b', 'i']] }],
  '.cue': [{ language: 'Cue Sheet', any: ['^[ \\t]*(?:FILE|TRACK|INDEX|PERFORMER|TITLE)[ \\t]+["0-9A-Za-z]'] }, { language: 'CUE', any: ['^package[ \\t]+\\w', '^[ \\t]*[#\\w"-]+[ \\t]*:[ \\t]'] }],
  '.sls': [{ language: 'Scheme', any: ['^[ \\t]*\\((?:define|library|import)\\b'] }],
  '.ss': [{ language: 'Silverstripe Templates', any: ['<%[ \\t]', '^[ \\t]*<[a-zA-Z!]'] }],
  '.workflow': [{ language: 'HCL', any: ['^(?:workflow|action)[ \\t]+"'] }],
  '.plt': [{ language: 'Gnuplot', any: ['^[ \\t]*(?:set|unset|plot|splot)[ \\t]+\\w'] }],
};

// Modelines: searched in the first and last `lines` lines of the sample; group 1 is looked up in `aliases`.
export const MODELINES = {
  emacs: { lines: 5, patterns: [
    '-\\*-[ \\t]*(?:[^\\n]*?;[ \\t]*)?[Mm]ode:[ \\t]*([A-Za-z0-9+#_.-]+)[^\\n]*?-\\*-',
    '-\\*-[ \\t]*([A-Za-z0-9+#_.-]+)[ \\t]*-\\*-',
  ] },
  vim: { lines: 5, patterns: [
    '(?:^|[ \\t])(?:vi|vim|ex):[ \\t]*(?:set?[ \\t]+)?(?:[^\\n]*?[ \\t:])?(?:ft|filetype|syntax)=([A-Za-z0-9+#_.-]+)',
  ] },
};

// Shebang handling is code (identical in lang.js and sift_lang.py); the data part is just these lists.
export const SHEBANG = { wrappers: ['env'], exec_pattern: 'exec[ \\t]+(\\w+)[ \\t\'"]+\\$0[ \\t\'"]+\\$@' };

// ---------------------------------------------------------------------------------------------- cheap symbol extraction
// language -> [[symbolKind, pattern]]  (group 1 = the name)   or   "Other Language" (= use that language's list)
const ID = '[A-Za-z_]\\w*';
const JSID = '[A-Za-z_$][\\w$]*';
const NOKW = '(?!(?:if|for|while|switch|catch|return|function|else|do|try|with|new|typeof|await|super|constructor)\\b)';
const JS = [
  ['function', `^[ \\t]*(?:export[ \\t]+)?(?:default[ \\t]+)?(?:async[ \\t]+)?function[ \\t]*\\*?[ \\t]*(${JSID})`],
  ['class', `^[ \\t]*(?:export[ \\t]+)?(?:default[ \\t]+)?(?:abstract[ \\t]+)?class[ \\t]+(${JSID})`],
  ['function', `^[ \\t]*(?:export[ \\t]+)?(?:const|let|var)[ \\t]+(${JSID})[ \\t]*(?::[^=\\n]+)?=[ \\t]*(?:async[ \\t]*)?(?:\\([^)\\n]*\\)|${JSID})[ \\t]*(?::[^=\\n]+)?=>`],
  ['method', `^[ \\t]+(?:(?:public|private|protected|static|async|readonly|override|get|set)[ \\t]+)*${NOKW}(${JSID})[ \\t]*\\([^)\\n]*\\)[ \\t]*(?::[^{\\n]+)?\\{`],
];
const C = [
  ['function', `^(?!(?:if|for|while|switch|return|else|do|typedef)\\b)[A-Za-z_][\\w \\t*]*?[ \\t*](${ID})[ \\t]*\\([^;{}()\\n]*\\)[ \\t]*(?:\\{[ \\t]*)?$`],
  ['type', `^[ \\t]*(?:typedef[ \\t]+)?(?:struct|enum|union)[ \\t]+(${ID})[ \\t]*\\{?[ \\t]*$`],
  ['macro', `^[ \\t]*#[ \\t]*define[ \\t]+(${ID})\\(`],
];
const LISP = [['function', '^\\((?:defun|defmacro|defvar|defparameter|defclass|defgeneric|defmethod|defstruct|define|define-syntax|define-record-type)[ \\t]+\\(?([^\\s()]+)']];
const SQL = [['object', ['^[ \\t]*create[ \\t]+(?:or[ \\t]+replace[ \\t]+)?(?:temp(?:orary)?[ \\t]+)?(?:unique[ \\t]+)?(?:table|view|materialized[ \\t]+view|function|procedure|trigger|index|type|schema|database)[ \\t]+(?:if[ \\t]+not[ \\t]+exists[ \\t]+)?([\\w."\\[\\]\\x60]+)', 'i']]];
export const SYMBOLS = {
  Python: [['function', `^[ \\t]*(?:async[ \\t]+)?def[ \\t]+(${ID})`], ['class', `^[ \\t]*class[ \\t]+(${ID})`]],
  Starlark: 'Python', Cython: 'Python', 'Jupyter Notebook': 'Python',
  JavaScript: JS,
  TypeScript: [...JS, ['type', `^[ \\t]*(?:export[ \\t]+)?(?:declare[ \\t]+)?(?:interface|type|enum|namespace)[ \\t]+(${JSID})`]],
  TSX: 'TypeScript', Vue: 'TypeScript', Svelte: 'TypeScript',
  Java: [
    ['class', `^[ \\t]*(?:(?:public|private|protected|abstract|final|static|sealed|strictfp)[ \\t]+)*(?:class|interface|enum|record|@interface)[ \\t]+(${ID})`],
    ['method', `^[ \\t]+(?:(?:public|private|protected|static|final|abstract|synchronized|native|default)[ \\t]+)+(?:<[^>\\n]+>[ \\t]+)?[\\w<>\\[\\],.? ]+?[ \\t]+(${ID})[ \\t]*\\(`],
  ],
  'C#': [
    ['class', `^[ \\t]*(?:(?:public|private|protected|internal|abstract|sealed|static|partial|readonly|ref|unsafe|file)[ \\t]+)*(?:class|interface|enum|struct|record(?:[ \\t]+(?:class|struct))?|namespace)[ \\t]+(${ID}(?:\\.${ID})*)`],
    ['method', `^[ \\t]+(?:(?:public|private|protected|internal|static|virtual|override|async|sealed|abstract|partial|extern|unsafe|new)[ \\t]+)+[\\w<>\\[\\],.? ]+?[ \\t]+(${ID})[ \\t]*(?:<[^>\\n]+>)?\\(`],
  ],
  Kotlin: [
    ['function', `^[ \\t]*(?:(?:public|private|protected|internal|open|abstract|inline|suspend|override|operator|infix|tailrec|external|final|actual|expect)[ \\t]+)*fun[ \\t]+(?:<[^>\\n]+>[ \\t]*)?(?:[\\w<>?,. ]+\\.)?(${ID})[ \\t]*\\(`],
    ['class', `^[ \\t]*(?:(?:public|private|protected|internal|open|abstract|sealed|data|enum|inner|value|annotation|final|actual|expect|companion)[ \\t]+)*(?:class|interface|object)[ \\t]+(${ID})`],
  ],
  Swift: [
    ['function', `^[ \\t]*(?:(?:public|private|fileprivate|internal|open|static|class|override|final|mutating|nonmutating|nonisolated|@\\w+)[ \\t]+)*func[ \\t]+(${ID})`],
    ['type', `^[ \\t]*(?:(?:public|private|fileprivate|internal|open|final|indirect|@\\w+)[ \\t]+)*(?:class|struct|enum|protocol|extension|actor)[ \\t]+(${ID}(?:\\.${ID})*)`],
  ],
  Go: [['function', `^func[ \\t]+(?:\\([^)\\n]*\\)[ \\t]*)?(${ID})`], ['type', `^type[ \\t]+(${ID})`]],
  Rust: [
    ['function', `^[ \\t]*(?:pub(?:\\([^)\\n]*\\))?[ \\t]+)?(?:(?:const|async|unsafe|default|extern(?:[ \\t]+"[^"\\n]*")?)[ \\t]+)*fn[ \\t]+(${ID})`],
    ['type', `^[ \\t]*(?:pub(?:\\([^)\\n]*\\))?[ \\t]+)?(?:struct|enum|trait|union|mod|type)[ \\t]+(${ID})`],
    ['macro', `^[ \\t]*macro_rules![ \\t]+(${ID})`],
  ],
  C,
  'C++': [
    ['function', `^(?!(?:if|for|while|switch|return|else|do|typedef|using|namespace|class|struct)\\b)[A-Za-z_][\\w \\t*&:<>,]*?[ \\t*&](${ID}(?:::~?${ID})*)[ \\t]*\\([^;{}()\\n]*\\)[ \\t]*(?:const[ \\t]*)?(?:noexcept[ \\t]*)?(?:override[ \\t]*)?(?:\\{[ \\t]*)?$`],
    ['class', `^[ \\t]*(?:template[ \\t]*<[^>\\n]*>[ \\t]*)?(?:class|struct|namespace|enum(?:[ \\t]+class)?)[ \\t]+(${ID})[ \\t]*(?:final[ \\t]*)?(?::[^;\\n]*)?\\{?[ \\t]*$`],
    C[2],
  ],
  'Objective-C': [
    ['class', `^[ \\t]*@(?:interface|implementation|protocol)[ \\t]+(${ID})`],
    ['method', `^[ \\t]*[-+][ \\t]*\\([^)\\n]*\\)[ \\t]*(${ID})`],
    C[0],
  ],
  'Objective-C++': 'Objective-C',
  Ruby: [['function', '^[ \\t]*def[ \\t]+(?:self\\.)?([A-Za-z_]\\w*[?!=]?)'], ['class', '^[ \\t]*(?:class|module)[ \\t]+([A-Z][\\w:]*)']],
  Crystal: 'Ruby',
  PHP: [
    ['function', `^[ \\t]*(?:(?:public|private|protected|static|abstract|final)[ \\t]+)*function[ \\t]+&?(${ID})`],
    ['class', `^[ \\t]*(?:(?:abstract|final|readonly)[ \\t]+)*(?:class|interface|trait|enum)[ \\t]+(${ID})`],
  ],
  Hack: 'PHP',
  Shell: [['function', '^[ \\t]*(?:function[ \\t]+)?([A-Za-z_][\\w-]*)[ \\t]*\\(\\)'], ['function', '^[ \\t]*function[ \\t]+([A-Za-z_][\\w-]*)[ \\t]*\\{']],
  Perl: [['function', `^[ \\t]*sub[ \\t]+(${ID})`], ['package', '^[ \\t]*package[ \\t]+([A-Za-z_][\\w:]*)']],
  Raku: [['function', '^[ \\t]*(?:multi[ \\t]+)?(?:sub|method)[ \\t]+([A-Za-z_][\\w-]*)'], ['class', '^[ \\t]*(?:unit[ \\t]+)?(?:class|role|grammar|module)[ \\t]+([A-Za-z_][\\w:-]*)']],
  Lua: [['function', '^[ \\t]*(?:local[ \\t]+)?function[ \\t]+([A-Za-z_][\\w.:]*)'], ['function', '^[ \\t]*(?:local[ \\t]+)?([A-Za-z_][\\w.]*)[ \\t]*=[ \\t]*function\\b']],
  Scala: [
    ['function', `^[ \\t]*(?:(?:private|protected|override|final|implicit|lazy|inline|abstract)(?:\\[[^\\]\\n]*\\])?[ \\t]+)*def[ \\t]+(${ID})`],
    ['class', `^[ \\t]*(?:(?:private|protected|final|implicit|abstract|sealed|case)(?:\\[[^\\]\\n]*\\])?[ \\t]+)*(?:class|object|trait|enum)[ \\t]+(${ID})`],
  ],
  Dart: [
    ['class', `^[ \\t]*(?:abstract[ \\t]+|sealed[ \\t]+|final[ \\t]+|base[ \\t]+)*(?:class|mixin|enum|extension)[ \\t]+(${ID})`],
    ['function', `^[ \\t]*(?:static[ \\t]+)?(?:[\\w<>?,\\[\\]]+[ \\t]+)?${NOKW}(${ID})[ \\t]*\\([^;\\n]*\\)[ \\t]*(?:async\\*?[ \\t]*)?\\{`],
  ],
  Haskell: [['function', "^([a-z_][\\w']*)[ \\t]*::"], ['type', "^(?:data|newtype|type|class)[ \\t]+([A-Z][\\w']*)"]],
  Elixir: [['function', '^[ \\t]*def(?:p|macro|macrop)?[ \\t]+([a-z_]\\w*[?!]?)'], ['module', '^[ \\t]*defmodule[ \\t]+([A-Z][\\w.]*)']],
  Erlang: [['function', '^([a-z]\\w*)\\([^\\n]*\\)[ \\t]*(?:when[^\\n]*)?->'], ['module', '^-module\\(([a-z]\\w*)\\)']],
  Clojure: [['function', '^\\((?:defn-?|defmacro|defmulti|defprotocol|defrecord|deftype|def)[ \\t]+(?:\\^[^\\s]+[ \\t]+)?([^\\s()\\[\\]{}]+)']],
  'Common Lisp': LISP, 'Emacs Lisp': LISP, Scheme: LISP, Racket: LISP,
  Julia: [['function', '^[ \\t]*function[ \\t]+([A-Za-z_][\\w.!]*)'], ['type', `^[ \\t]*(?:mutable[ \\t]+)?struct[ \\t]+(${ID})`], ['module', `^[ \\t]*(?:macro|module|abstract[ \\t]+type)[ \\t]+(${ID})`]],
  R: [['function', '^[ \\t]*([A-Za-z.][\\w.]*)[ \\t]*(?:<-|=)[ \\t]*function\\b']],
  MATLAB: [['function', '^[ \\t]*function[ \\t]+(?:[^=\\n(]*=[ \\t]*)?([A-Za-z]\\w*)'], ['class', '^[ \\t]*classdef[ \\t]+(?:\\([^)\\n]*\\)[ \\t]*)?([A-Za-z]\\w*)']],
  PowerShell: [['function', ['^[ \\t]*(?:function|filter)[ \\t]+([A-Za-z_][\\w:-]*)', 'i']], ['class', ['^[ \\t]*(?:class|enum)[ \\t]+([A-Za-z_]\\w*)', 'i']]],
  SQL, PLpgSQL: 'SQL', TSQL: 'SQL', PLSQL: 'SQL', SQLPL: 'SQL',
  Markdown: [['heading', '^#{1,6}[ \\t]+([^\\n]+?)[ \\t]*#*$']],
  Makefile: [['target', '^([A-Za-z0-9_./-]+)[ \\t]*:(?!=)']],
  Dockerfile: [['stage', ['^from[ \\t]+[^\\s]+[ \\t]+as[ \\t]+([^\\s]+)', 'i']]],
  Zig: [['function', `^[ \\t]*(?:pub[ \\t]+)?(?:export[ \\t]+)?(?:inline[ \\t]+)?fn[ \\t]+(${ID})`], ['type', `^[ \\t]*(?:pub[ \\t]+)?const[ \\t]+(${ID})[ \\t]*=[ \\t]*(?:packed[ \\t]+|extern[ \\t]+)?(?:struct|enum|union)\\b`]],
  Nim: [['function', `^[ \\t]*(?:proc|func|method|iterator|template|macro)[ \\t]+(${ID})`]],
  OCaml: [['function', "^[ \\t]*let[ \\t]+(?:rec[ \\t]+)?([a-z_][\\w']*)"], ['type', "^[ \\t]*(?:module|type)[ \\t]+(?:rec[ \\t]+)?([A-Za-z_][\\w']*)"]],
  'F#': [['function', "^[ \\t]*(?:let|member)[ \\t]+(?:(?:rec|inline|private|mutable)[ \\t]+)*(?:\\w+\\.)?([A-Za-z_][\\w']*)"], ['type', "^[ \\t]*(?:type|module)[ \\t]+([A-Za-z_][\\w.']*)"]],
  Groovy: [['function', `^[ \\t]*(?:(?:public|private|protected|static|final)[ \\t]+)*def[ \\t]+(${ID})[ \\t]*\\(`], ['class', `^[ \\t]*(?:(?:public|private|abstract|final)[ \\t]+)*(?:class|interface|trait|enum)[ \\t]+(${ID})`]],
  HCL: [['block', '^(?:variable|output|module|provider)[ \\t]+"([^"\\n]+)"'], ['block', '^(?:resource|data)[ \\t]+"[^"\\n]+"[ \\t]+"([^"\\n]+)"']],
  'Protocol Buffer': [['type', `^[ \\t]*(?:message|enum|service)[ \\t]+(${ID})`], ['function', `^[ \\t]*rpc[ \\t]+(${ID})`]],
  GraphQL: [['type', `^[ \\t]*(?:type|interface|enum|input|union|scalar|query|mutation|subscription|fragment)[ \\t]+(${ID})`]],
  Verilog: [['module', `^[ \\t]*(?:module|interface|package|class|program)[ \\t]+(${ID})`]],
  SystemVerilog: 'Verilog',
  VHDL: [['module', [`^[ \\t]*(?:entity|architecture|package(?:[ \\t]+body)?|component|function|procedure)[ \\t]+(${ID})`, 'i']]],
  Fortran: [['function', [`^[ \\t]*(?:(?:pure|elemental|recursive)[ \\t]+)*(?:subroutine|function|module|program)[ \\t]+(${ID})`, 'i']]],
  Pascal: [['function', ['^[ \\t]*(?:procedure|function|constructor|destructor)[ \\t]+([A-Za-z_][\\w.]*)', 'i']]],
  Assembly: [['label', '^([A-Za-z_.][\\w.]*):']],
  'Unix Assembly': 'Assembly',
  'Vim script': [['function', '^[ \\t]*fu(?:n(?:c(?:t(?:i(?:on?)?)?)?)?)?!?[ \\t]+([A-Za-z_#:.][\\w#:.]*)']],
  Solidity: [['class', `^[ \\t]*(?:abstract[ \\t]+)?(?:contract|interface|library)[ \\t]+(${ID})`], ['function', `^[ \\t]*(?:function|event|modifier|struct|enum)[ \\t]+(${ID})`]],
  GDScript: [['function', `^[ \\t]*(?:static[ \\t]+)?func[ \\t]+(${ID})`], ['class', `^[ \\t]*class(?:_name)?[ \\t]+(${ID})`]],
  Tcl: [['function', '^[ \\t]*proc[ \\t]+([\\w:]+)']],
  CMake: [['function', ['^[ \\t]*(?:function|macro)[ \\t]*\\([ \\t]*([A-Za-z_]\\w*)', 'i']]],
  TOML: [['section', '^[ \\t]*\\[+([^\\]\\n]+)\\]+']],
  INI: 'TOML', 'Git Config': 'TOML', EditorConfig: 'TOML',
  SCSS: [['mixin', '^[ \\t]*@(?:mixin|function|keyframes)[ \\t]+([\\w-]+)']],
  CSS: [['keyframes', '^[ \\t]*@keyframes[ \\t]+([\\w-]+)']],
  Less: 'SCSS',
};
