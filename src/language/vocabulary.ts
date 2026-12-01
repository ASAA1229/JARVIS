/**
 * Hand-written vocabulary for the language layer (E3:D4.23).
 *
 * Origin and licence: every list in this file was written for this repository (Apache-2.0, like the rest of
 * the project). Nothing is copied from a third-party word list or corpus. The generated companion
 * (wordlist.generated.ts) is derived only from text already in this repository by tools/buildWordlist.mjs.
 */

/** Common English words (function words, everyday verbs, nouns and adjectives people type into a chat). */
export const CURATED_COMMON = `a about above across act add after again against age ago agree ahead all allow almost alone along already also
although always am among an and another answer any anyone anything appear are area around as ask at available away back bad base be because
become been before begin behind being believe below best better between big bit black both bring build business but buy by call can cannot care
carry case cause certain change check choose city clear close come common company complete consider continue control copy correct could country
course create current cut day deal decide deep describe design detail develop did die different do does done down draw during each early easy edit
either else empty end enough enter even evening ever every example exist expect explain fact fail fall family far fast feel few field fill final
find fine finish first fit follow food for form found free friend from front full further future game general get give go good great group grow
had half hand happen hard has have he head hear help her here high him his hold home hope hour house how however human i idea if important in
include increase indeed information instead into is issue it item its job just keep kind know large last late later lead learn least leave left
less let level life like likely line list little live long look lose lot love low made main make man many may me mean meet member might mind more
most move much must my name near need never new next night no none normal not note nothing now number of off often old on once one only open or
order other our out over own page part party past pay people perhaps person place plan play point possible power present press pretty problem
produce program provide public put question quick quite rather read ready real reason receive recent record remember remove repeat report
require rest result return right room run said same save say school search second see seem send sentence set several shall she should show side
simple since small so some someone something soon sort sound speak special start state stay still stop story study such sure take talk tell than
thank thanks that the their them then there these they thing think this those though thought three through time to today together too took top
toward try turn two type under understand until up upon us use used user usual very view wait walk want was watch way we week well went were what
when where whether which while who whole whom whose why will with within without word work world would write wrong year yes yet you young your
yours able account action active actual address admin advice agent alert allowed amount analysis annual apply approve approval april argument
article assign assist attach attempt august author automatic average avoid backup balance basic battery behavior benefit billing block book
border both bottom branch break brief browser budget bug button cancel capacity capital card category central certain channel character charge
chart chat choice client code collect color column comment commit communicate compare complex component computer concept condition confirm
connect connection consider contact content context contract convert cost create credit current custom customer daily dashboard data date
deadline default delete deliver demand department deploy description desktop device different digital direct directory disable discuss display
document domain download draft driver duplicate edit effect email employee enable engine environment error event exact exchange execute exit
expand expense export extend external extra factor feature feedback file filter finance fix flow focus folder format forward frame function
fund generate global goal group guide handle header health history host icon image import improve incident index industry initial input
inside install instance integrate interface internal internet invite invoice join key label language laptop launch layer layout length letter
library license limit link load local location lock login logout machine manage manager manual map mark market match material matter maximum
meeting memory menu message method minimum minute mobile mode model module money monitor month move multiple network notice notify object offer
office online operate option output owner package parameter parent password path pattern payment permission personal phone picture plain
platform policy popular portal position post prefer prepare preview previous price primary print priority private process product profile
progress project property protect provider publish purchase quality query queue range rate reach recommend refresh region register release
reload remote rename replace reply request reset resource response restart restore review role route rule safe sample schedule screen script
section secure security select sequence server service session setting setup share sheet shell shift signal similar site size skill slow
software solution source space speed split standard status step storage store stream string structure style subject submit success summary
supply support switch symbol system table target task team template terminal test text theme ticket timeline title tool topic track
transfer translate trigger trust unit unknown update upgrade upload usage valid value vendor version video visible voice warning website
window workflow workspace yesterday zone
accept access additional analyze announce appointment arrange attend clean compose contain cover decrease define demonstrate depend detect
determine discover divide ensure establish evaluate exceed extract gather identify imagine implement indicate inform insert inspect
introduce invest involve locate maintain measure mention modify negotiate obtain occur organize pause perform prevent promote prove recall
reduce refer reflect refuse relate rely repair represent resolve respond restrict retrieve reveal separate serve settle simplify solve
specify suggest summarize suspend synchronize terminate transform unlock validate verify visit wonder
aren't can't couldn't didn't doesn't don't hadn't hasn't haven't he'd he'll he's i'd i'll i'm i've isn't it'd it'll it's let's shouldn't
that's there's they'd they'll they're they've wasn't we'd we'll we're we've weren't what's where's who's won't wouldn't you'd you'll you're you've
`;

/** Technical vocabulary common in software, operations and AI work. */
export const CURATED_TECH = `api apis app apps application applications array async await backend bandwidth binary bitmap boolean bootstrap
bundle cache callback chatbot checksum cli cloud cluster codebase compile compiler component config configuration
console container cookie cpu credential cron crypto csv database dataset debug debugger dependency deploy deployment devops dns docker
endpoint encrypt encryption env exception extension fallback firewall framework frontend gateway git github gpu hash hostname html
http https iframe integration interpreter ios json kernel kubernetes latency lint linter localhost logging middleware
migration mock namespace nginx node npm oauth ollama onboarding offline orchestration param parser payload pipeline
plugin pointer postgres protocol proxy pull push python react redis refactor regex registry repo repository runtime
sandbox schema sdk serializer serverless snapshot socket sql ssh ssl stack stdout subnet syntax tcp thread timeout token
toolchain tooltip trace transpile tunnel typescript udp ui url usb utf uuid ux validation variable vpn webhook websocket wifi yaml xml
llm llms embedding embeddings inference prompt prompts finetune finetuning vector rag tokenizer transformer chatgpt gpt models
jarvis asaa
`;

/** Canonical display forms, keyed by lowercase. Applied only where the canonical form differs from lowercase. */
export const CANONICAL_CASING: Readonly<Record<string, string>> = Object.freeze({
  ai: 'AI', api: 'API', apis: 'APIs', json: 'JSON', url: 'URL', urls: 'URLs', html: 'HTML', css: 'CSS', sql: 'SQL', ui: 'UI', ux: 'UX',
  cpu: 'CPU', gpu: 'GPU', ram: 'RAM', usb: 'USB', http: 'HTTP', https: 'HTTPS', ssl: 'SSL', tls: 'TLS', ssh: 'SSH', dns: 'DNS',
  tcp: 'TCP', udp: 'UDP', llm: 'LLM', llms: 'LLMs', rag: 'RAG', ocr: 'OCR', pdf: 'PDF', csv: 'CSV', xml: 'XML', yaml: 'YAML', jwt: 'JWT',
  oauth: 'OAuth', github: 'GitHub', gitlab: 'GitLab', javascript: 'JavaScript', typescript: 'TypeScript', nodejs: 'Node.js',
  ollama: 'Ollama', jarvis: 'JARVIS', asaa: 'ASAA', android: 'Android', macos: 'macOS', ios: 'iOS', python: 'Python', docker: 'Docker',
  kubernetes: 'Kubernetes', postgresql: 'PostgreSQL', mysql: 'MySQL', mongodb: 'MongoDB', redis: 'Redis', vpn: 'VPN', sdk: 'SDK',
  cli: 'CLI', utf: 'UTF', uuid: 'UUID', chatgpt: 'ChatGPT', gpt: 'GPT', wifi: 'Wi-Fi', i: 'I',
});

/**
 * Informal spellings and chat abbreviations. Each maps to an expansion with a fixed confidence.
 * Deliberately short: ambiguous ones (r, k, n) are left out.
 */
export const ABBREVIATIONS: Readonly<Record<string, { to: string; confidence: number }>> = Object.freeze({
  u: { to: 'you', confidence: 0.85 }, ur: { to: 'your', confidence: 0.8 }, pls: { to: 'please', confidence: 0.9 }, plz: { to: 'please', confidence: 0.9 },
  thx: { to: 'thanks', confidence: 0.9 }, tnx: { to: 'thanks', confidence: 0.9 }, msg: { to: 'message', confidence: 0.85 }, abt: { to: 'about', confidence: 0.85 },
  cuz: { to: 'because', confidence: 0.85 }, bcoz: { to: 'because', confidence: 0.85 }, tho: { to: 'though', confidence: 0.8 },
  dont: { to: "don't", confidence: 0.9 }, cant: { to: "can't", confidence: 0.9 }, didnt: { to: "didn't", confidence: 0.9 }, doesnt: { to: "doesn't", confidence: 0.9 },
  isnt: { to: "isn't", confidence: 0.9 }, wasnt: { to: "wasn't", confidence: 0.9 }, couldnt: { to: "couldn't", confidence: 0.9 }, shouldnt: { to: "shouldn't", confidence: 0.9 },
  wouldnt: { to: "wouldn't", confidence: 0.9 }, im: { to: "I'm", confidence: 0.85 }, ive: { to: "I've", confidence: 0.85 }, thru: { to: 'through', confidence: 0.85 },
  gonna: { to: 'going to', confidence: 0.8 }, wanna: { to: 'want to', confidence: 0.8 }, gotta: { to: 'have to', confidence: 0.75 }, rn: { to: 'right now', confidence: 0.75 },
  idk: { to: "I don't know", confidence: 0.8 }, imo: { to: 'in my opinion', confidence: 0.75 },
  accnt: { to: 'account', confidence: 0.85 }, pwd: { to: 'password', confidence: 0.75 },
  teh: { to: 'the', confidence: 0.9 }, hte: { to: 'the', confidence: 0.9 }, adn: { to: 'and', confidence: 0.9 }, taht: { to: 'that', confidence: 0.9 },
  yuo: { to: 'you', confidence: 0.9 }, waht: { to: 'what', confidence: 0.9 }, thier: { to: 'their', confidence: 0.9 },
  usr: { to: 'user', confidence: 0.9 }, mgr: { to: 'manager', confidence: 0.8 }, dept: { to: 'department', confidence: 0.85 }, yr: { to: 'year', confidence: 0.8 },
});
