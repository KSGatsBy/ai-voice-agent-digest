import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

const root = process.cwd();
const dataFile = path.join(root, 'data/daily-updates.json');

const apiKey = process.env.OPENAI_API_KEY;
if (!apiKey) {
  throw new Error('OPENAI_API_KEY is missing; cannot generate AI digest.');
}
const apiBase = (process.env.OPENAI_BASE_URL || 'https://gw.gburouter.com/v1').replace(/\/+$/, '');
const apiModel = process.env.OPENAI_MODEL || 'gbu-azure-gpt-6-luna';
const ghToken = process.env.GITHUB_TOKEN || '';

const now = new Date();
const bjtNow = new Date(now.getTime() + 8 * 3600000);
const targetDate = (process.env.TARGET_DATE || '').trim() || bjtNow.toISOString().slice(0, 10);
const forceRegenerate = process.env.FORCE_REGENERATE === 'true';

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function atomicWriteJson(filePath, obj) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  await rename(tmp, filePath);
}

async function readStore() {
  try {
    const raw = JSON.parse(await readFile(dataFile, 'utf8'));
    if (raw && typeof raw.daily === 'object' && raw.daily) return raw;
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  return { schema_version: '1.0', updated_at: null, daily: {} };
}

const store = await readStore();
if (store.daily[targetDate] && !forceRegenerate) {
  console.log(`Digest for ${targetDate} already exists (set FORCE_REGENERATE=true to overwrite). Skipping.`);
  process.exit(0);
}

// Track recently published URLs across prior automated issues so daily updates stay fresh.
const priorUrls = new Set();
for (const [dKey, issue] of Object.entries(store.daily)) {
  if (dKey === targetDate || !issue) continue;
  for (const listName of ['highlights', 'competitor_updates', 'github_top5', 'product_hunt_top5']) {
    for (const item of issue[listName] || []) {
      if (item?.url) priorUrls.add(String(item.url).trim());
    }
  }
  for (const group of issue.thematic || []) {
    for (const item of group?.items || []) {
      if (item?.url) priorUrls.add(String(item.url).trim());
    }
  }
}

const VOICE_RE = /\b(asr|stt|tts|vad|whisper|speech|voice|dictat\w*|transcri\w*|audio|barge-?in|diariz\w*|deepgram|elevenlabs|cartesia|livekit|pipecat|sherpa-?onnx|silero|kokoro|f5-?tts|wispr|typeless|voiskey|aqua\s*voice|realtime\s+audio|voice\s*agent|spoken|acoustic|phoneme|pronunciation)\b|语音|听写|转写|音色|朗读|音声|ボイス/i;
const COMPETITOR_RE = /\b(wispr\s*flow|typeless|voiskey|aqua\s*voice|deepgram|elevenlabs|cartesia|assemblyai|livekit|pipecat|superwhisper|macwhisper|voice\s*ink|voiceink)\b/i;
const EXCLUDE_SELF_RE = /\bsimeji\b/i;

function decodeEntities(str) {
  return String(str || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function parseXmlFeed(xml, sourceLabel) {
  const items = [];
  const blockRe = /<(item|entry)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  let match;
  while ((match = blockRe.exec(xml)) !== null) {
    const block = match[2];
    const title = decodeEntities((block.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '');
    const summary = decodeEntities(
      (block.match(/<(?:summary|description|content)\b[^>]*>([\s\S]*?)<\/(?:summary|description|content)>/i) || [])[1] || ''
    );
    const pubRaw = (block.match(/<(?:pubDate|published|updated|dc:date)\b[^>]*>([\s\S]*?)<\/(?:pubDate|published|updated|dc:date)>/i) || [])[1] || '';
    let link = '';
    const atomLink = block.match(/<link\b[^>]*\bhref=["']([^"']+)["'][^>]*\/?>/i);
    const rssLink = block.match(/<link\b[^>]*>([\s\S]*?)<\/link>/i);
    if (atomLink) link = atomLink[1].trim();
    else if (rssLink) link = decodeEntities(rssLink[1]);
    if (!title || !link || !/^https?:\/\//i.test(link)) continue;
    const ts = Date.parse(pubRaw);
    const isoDate = Number.isFinite(ts) ? new Date(ts).toISOString().slice(0, 10) : '';
    items.push({
      source: sourceLabel,
      title: title.slice(0, 220),
      summary: summary.slice(0, 480),
      published: isoDate,
      ts: Number.isFinite(ts) ? ts : 0,
      url: link
    });
  }
  return items;
}

async function safeFetchJson(url, headers = {}) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'ai-voice-agent-digest-bot/1.0', Accept: 'application/json', ...headers },
    signal: AbortSignal.timeout(20000)
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

async function safeFetchText(url, headers = {}) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'ai-voice-agent-digest-bot/1.0', Accept: 'application/atom+xml, application/rss+xml, application/xml, text/xml, */*', ...headers },
    signal: AbortSignal.timeout(20000)
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.text();
}

const candidates = [];
const githubCandidates = [];
const phCandidates = [];
const seenUrls = new Set();

function addCandidate(list, entry) {
  const cleanUrl = String(entry.url || '').trim();
  if (!cleanUrl || !/^https?:\/\//i.test(cleanUrl)) return;
  if (EXCLUDE_SELF_RE.test(`${entry.title} ${entry.summary}`)) return;
  if (seenUrls.has(cleanUrl)) return;
  seenUrls.add(cleanUrl);
  list.push({ ...entry, url: cleanUrl, seen_before: priorUrls.has(cleanUrl) });
}

// 1. GitHub Search API (Voice / ASR / VAD / TTS / Voice Agent open-source repos)
const pushedSince = new Date(now.getTime() - 14 * 86400000).toISOString().slice(0, 10);
const ghHeaders = ghToken ? { Authorization: `Bearer ${ghToken}` } : {};
const ghQueries = [
  `(whisper OR sherpa-onnx OR faster-whisper OR speech-to-text) pushed:>=${pushedSince} stars:>200`,
  `("voice-agent" OR pipecat OR livekit OR "silero-vad" OR dictation) pushed:>=${pushedSince} stars:>100`,
  `(text-to-speech OR voice-cloning OR kokoro OR f5-tts OR chatterbox) pushed:>=${pushedSince} stars:>200`
];

for (const q of ghQueries) {
  try {
    const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&sort=updated&order=desc&per_page=8`;
    const data = await safeFetchJson(url, ghHeaders);
    for (const repo of data.items || []) {
      const desc = String(repo.description || '').trim();
      const topics = Array.isArray(repo.topics) ? repo.topics.join(', ') : '';
      if (!VOICE_RE.test(`${repo.full_name} ${desc} ${topics}`)) continue;
      addCandidate(githubCandidates, {
        kind: 'github_repo',
        source: 'GitHub Search API',
        repo: repo.full_name,
        title: `${repo.full_name} (★${repo.stargazers_count})`,
        summary: `${desc}${topics ? ` [Topics: ${topics}]` : ''}`,
        stars: repo.stargazers_count,
        language: repo.language || 'Multi-language',
        published: String(repo.pushed_at || '').slice(0, 10),
        url: repo.html_url
      });
    }
  } catch (err) {
    console.warn(`[collect] GitHub search failed (${q.slice(0, 30)}...): ${err.message}`);
  }
}

// 2. GitHub Releases Atom feeds for core Voice AI frameworks
const releaseRepos = [
  'ggml-org/whisper.cpp',
  'k2-fsa/sherpa-onnx',
  'pipecat-ai/pipecat',
  'livekit/agents',
  'SYSTRAN/faster-whisper',
  'snakers4/silero-vad'
];
const cutoff14d = now.getTime() - 14 * 86400000;
for (const repo of releaseRepos) {
  try {
    const xml = await safeFetchText(`https://github.com/${repo}/releases.atom`);
    const parsed = parseXmlFeed(xml, `GitHub Releases (${repo})`);
    for (const item of parsed.slice(0, 2)) {
      if (item.ts && item.ts < cutoff14d) continue;
      addCandidate(candidates, {
        kind: 'release',
        source: `GitHub Releases (${repo})`,
        title: `${repo} 发布 ${item.title}`,
        summary: item.summary || `${repo} 新版本发布`,
        published: item.published,
        url: item.url
      });
    }
  } catch (err) {
    console.warn(`[collect] Release feed failed (${repo}): ${err.message}`);
  }
}

// 3. Hacker News Algolia API (past 7 days voice AI stories & competitor launches)
const hnSince = Math.floor((now.getTime() - 7 * 86400000) / 1000);
const hnQueries = [
  'voice agent',
  'speech-to-text',
  'Whisper',
  'text-to-speech',
  'Wispr Flow',
  'Typeless',
  'Aqua Voice',
  'Deepgram',
  'ElevenLabs',
  'LiveKit',
  'Pipecat',
  'voice dictation'
];
for (const q of hnQueries) {
  try {
    const url = `https://hn.algolia.com/api/v1/search_by_date?tags=story&query=${encodeURIComponent(q)}&numericFilters=created_at_i>${hnSince},points>=2&hitsPerPage=8`;
    const data = await safeFetchJson(url);
    for (const hit of data.hits || []) {
      const title = decodeEntities(hit.title || '');
      const storyText = decodeEntities(hit.story_text || '');
      if (!title || !VOICE_RE.test(`${title} ${storyText}`)) continue;
      const itemUrl = (hit.url && /^https?:\/\//i.test(hit.url)) ? hit.url : `https://news.ycombinator.com/item?id=${hit.objectID}`;
      addCandidate(candidates, {
        kind: COMPETITOR_RE.test(`${title} ${storyText}`) ? 'competitor_or_news' : 'hn_story',
        source: `Hacker News (${hit.points || 0} pts / ${hit.num_comments || 0} comments)`,
        title,
        summary: storyText.slice(0, 420) || `HN 社区讨论（${hit.points || 0} 赞，${hit.num_comments || 0} 条评论）`,
        points: hit.points || 0,
        published: String(hit.created_at || '').slice(0, 10),
        url: itemUrl
      });
    }
  } catch (err) {
    console.warn(`[collect] HN search failed (${q}): ${err.message}`);
  }
}

// 4. Official RSS / Atom feeds (arXiv Speech/Audio, Product Hunt, AI Lab Blogs)
const rssSources = [
  { label: 'arXiv eess.AS (Audio & Speech)', url: 'https://rss.arxiv.org/rss/eess.AS', kind: 'paper', limit: 6 },
  { label: 'arXiv cs.SD (Sound)', url: 'https://rss.arxiv.org/rss/cs.SD', kind: 'paper', limit: 4 },
  { label: 'Product Hunt', url: 'https://www.producthunt.com/feed', kind: 'product_hunt', limit: 8 },
  { label: 'Hugging Face Blog', url: 'https://huggingface.co/blog/feed.xml', kind: 'blog', limit: 4 },
  { label: 'OpenAI News', url: 'https://openai.com/news/rss.xml', kind: 'blog', limit: 4 },
  { label: 'Google AI Blog', url: 'https://blog.google/technology/ai/rss/', kind: 'blog', limit: 4 }
];
const cutoff7d = now.getTime() - 7 * 86400000;
for (const feed of rssSources) {
  try {
    const xml = await safeFetchText(feed.url);
    const parsed = parseXmlFeed(xml, feed.label);
    let kept = 0;
    for (const item of parsed) {
      if (kept >= feed.limit) break;
      if (item.ts && item.ts < cutoff7d) continue;
      if (!VOICE_RE.test(`${item.title} ${item.summary}`)) continue;
      if (feed.kind === 'product_hunt') {
        addCandidate(phCandidates, { kind: 'product_hunt', ...item });
      } else {
        addCandidate(candidates, { kind: feed.kind, ...item });
      }
      kept++;
    }
  } catch (err) {
    console.warn(`[collect] RSS failed (${feed.label}): ${err.message}`);
  }
}

// Prefer fresh (unseen) items first, then rank by engagement/stars/recency.
const freshFirst = (a, b) => Number(a.seen_before) - Number(b.seen_before);
candidates.sort((a, b) => freshFirst(a, b) || (b.points || 0) - (a.points || 0) || String(b.published || '').localeCompare(String(a.published || '')));
githubCandidates.sort((a, b) => freshFirst(a, b) || (b.stars || 0) - (a.stars || 0));
phCandidates.sort((a, b) => freshFirst(a, b) || String(b.published || '').localeCompare(String(a.published || '')));

const topNews = candidates.slice(0, 22);
const topRepos = githubCandidates.slice(0, 10);
const topPh = phCandidates.slice(0, 8);

console.log(`Collected real candidates for ${targetDate}: news/releases/papers=${topNews.length}, github=${topRepos.length}, ph=${topPh.length}`);
if (topNews.length === 0 && topRepos.length === 0 && topPh.length === 0) {
  throw new Error('Zero real voice-AI candidates fetched from public sources; aborting to avoid fabrication.');
}

const allowedById = new Map();
const allowedUrls = new Set();
let seq = 1;
const pack = list => list.map(item => {
  const sid = `S${seq++}`;
  allowedById.set(sid, item.url);
  allowedUrls.add(item.url);
  return { source_id: sid, ...item };
});

const packedInput = {
  target_date: targetDate,
  news_and_releases: pack(topNews),
  github_repos: pack(topRepos),
  product_hunt: pack(topPh)
};

const systemPrompt = `你是一位专注于纯语音 AI（ASR 语音识别、VAD 端点检测与人声打断、口语清洗与 ITN、端侧离线语音引擎、TTS 与音色克隆、Voice Agent 全局听写与竞品应用）的资深行业分析师与产品策略专家。
你的任务是仅依据下方提供的真实公网抓取候选素材，为 Simeji（百度日本多语言/语音输入法与翻译产品）团队生成 ${targetDate} 的结构化《AI 语音与 Voice Agent 行业深度日报》。

【严格反幻觉与过滤铁律】：
1. 只能基于提供的候选素材编写，严禁编造素材中不存在的新闻、数字、发布事件或链接。
2. 每一条输出项（highlights、competitor_updates、thematic.items、github_top5、product_hunt_top5）都必须附带对应的 "source_id" 和完全逐字一致的原始 "url"。
3. 强制剔除 Simeji 自家新闻、与语音无关的纯文本大模型/文生图/文生视频新闻；优先选用 seen_before=false 的最新动态。
4. 若某板块在今日候选素材中没有合格真实条目（例如今日无 Product Hunt 语音新品或无特定竞品动态），该数组必须诚实返回空数组 []，绝不硬凑。

【输出 JSON 结构要求】（只返回合法 JSON 对象，不含 Markdown 代码块）：
{
  "date": "${targetDate}",
  "title": "AI 语音与 Voice Agent 行业深度日报 (${targetDate})",
  "summary": [
    "【${targetDate} 产品体验】...",
    "【${targetDate} 模型技术】...",
    "【${targetDate} 商业与场景】..."
  ],
  "product_takeaway": [
    "体验优化：...",
    "模型技术：...",
    "场景扩展：..."
  ],
  "highlights": [
    {
      "id": 1,
      "source_id": "S1",
      "title": "中文精炼标题",
      "category": "💡 产品体验提升 | 🛠 技术创新类 | 🚀 场景拓展类",
      "keywords": ["#标签1", "#标签2", "#标签3"],
      "summary": "3-4 句忠实中文摘要，保留关键技术指标/社区热度数据。",
      "deep_insight": { "ux 或 tech 或 scenario（仅填与 category 对应的一个键）": "【核心特点】：... ➔ 【Simeji落地启发】：..." },
      "source": "来源平台",
      "evidence": "简短事实依据（如 GitHub Release / HN 热度 / arXiv）",
      "url": "候选素材原样 URL"
    }
  ],
  "competitor_updates": [
    {
      "source_id": "S...",
      "product": "竞品名（如 Wispr Flow / Typeless / Aqua Voice / Voiskey / Deepgram / ElevenLabs / LiveKit 等）",
      "title": "中文动态标题",
      "date": "${targetDate}",
      "published_at": "YYYY-MM-DD",
      "summary": "2-3 句客观摘要",
      "insight": { "ux 或 tech 或 scenario": "对 Simeji / Voiskey 的具体启发" },
      "source": "来源",
      "priority": 10,
      "url": "候选素材原样 URL"
    }
  ],
  "thematic": [
    {
      "topic": "主题名（如：ASR 与流式识别 / 端侧轻量化语音 / Voice Agent 与实时对话 / TTS 与音色合成）",
      "topic_insight": "1 句话主题级启示",
      "items": [
        {
          "source_id": "S...",
          "title": "中文标题",
          "summary": "2-3 句中文摘要",
          "keywords": ["#标签1", "#标签2"],
          "insight": { "ux 或 tech 或 scenario": "具体落地启发" },
          "url": "候选素材原样 URL"
        }
      ]
    }
  ],
  "github_top5": [
    {
      "source_id": "S...",
      "repo": "owner/repo",
      "name": "owner/repo",
      "position": "1-2 句项目定位与核心架构",
      "pain_point": "1 句解决的核心痛点",
      "platform": "适用平台/语言",
      "evidence": "⭐ Star 数与最近更新",
      "user_reason": "1 句开发者采用理由",
      "discussion": "1 句社区核心关注点",
      "url": "候选素材原样 URL"
    }
  ],
  "product_hunt_top5": [
    {
      "source_id": "S...",
      "name": "产品名",
      "position": "1-2 句产品定位",
      "pain_point": "1 句解决痛点",
      "platform": "适用平台",
      "evidence": "Product Hunt 发布动态",
      "user_reason": "1 句用户采用理由",
      "discussion": "1 句核心讨论点",
      "url": "候选素材原样 URL"
    }
  ]
}
highlights 请精选 3-5 条今日最有价值的真实语音动态；github_top5 从 github_repos 中挑选最多 5 个真实仓库；thematic 组织 2-3 个主题（每主题 1-2 条真实条目）。`;

async function callLlmWithBackoff(messages) {
  const maxRetries = 4;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const res = await fetch(`${apiBase}/chat/completions`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(120000),
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: apiModel,
        response_format: { type: 'json_object' },
        temperature: 0.2,
        messages
      })
    });
    if (res.ok) {
      const body = await res.json();
      const text = body.choices?.[0]?.message?.content || '';
      return JSON.parse(text);
    }
    const errBody = await res.json().catch(() => ({}));
    const msg = String(errBody.error?.message || '').split(apiKey).join('[REDACTED]').slice(0, 400);
    if ([429, 502, 503, 504].includes(res.status) && attempt < maxRetries) {
      const retryHeader = Number(res.headers?.get?.('retry-after') || 0);
      const waitSec = Math.min(60, Math.max(retryHeader || 0, (attempt + 1) * 15));
      console.warn(`[llm] HTTP ${res.status}; backing off ${waitSec}s (retry ${attempt + 1}/${maxRetries})`);
      await sleep(waitSec * 1000);
      continue;
    }
    throw new Error(`LLM HTTP ${res.status}: ${msg}`);
  }
}

function sanitizeGroundedList(items) {
  if (!Array.isArray(items)) return [];
  const cleaned = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    let verifiedUrl = '';
    if (item.url && allowedUrls.has(String(item.url).trim())) {
      verifiedUrl = String(item.url).trim();
    } else if (item.source_id && allowedById.has(String(item.source_id).trim())) {
      verifiedUrl = allowedById.get(String(item.source_id).trim());
    }
    if (!verifiedUrl) continue;
    const copy = { ...item, url: verifiedUrl };
    delete copy.source_id;
    cleaned.push(copy);
  }
  return cleaned;
}

const rawDigest = await callLlmWithBackoff([
  { role: 'system', content: systemPrompt },
  { role: 'user', content: 'Return a valid JSON object strictly grounded in the following real fetched candidates:\n' + JSON.stringify(packedInput) }
]);

const sanitizedHighlights = sanitizeGroundedList(rawDigest.highlights).map((h, i) => ({ ...h, id: i + 1 }));
const sanitizedCompetitors = sanitizeGroundedList(rawDigest.competitor_updates);
const sanitizedGithub = sanitizeGroundedList(rawDigest.github_top5).slice(0, 5);
const sanitizedPh = sanitizeGroundedList(rawDigest.product_hunt_top5).slice(0, 5);
const sanitizedThematic = (Array.isArray(rawDigest.thematic) ? rawDigest.thematic : [])
  .map(g => ({
    topic: String(g?.topic || '行业专题').trim(),
    ...(g?.topic_insight ? { topic_insight: String(g.topic_insight).trim() } : {}),
    items: sanitizeGroundedList(g?.items)
  }))
  .filter(g => g.items.length > 0);

const totalItems = sanitizedHighlights.length + sanitizedCompetitors.length + sanitizedGithub.length + sanitizedPh.length +
  sanitizedThematic.reduce((n, g) => n + g.items.length, 0);
if (totalItems === 0) {
  throw new Error('Generated digest had zero URL-verified items; refusing to save.');
}

const finalIssue = {
  date: targetDate,
  title: String(rawDigest.title || `AI 语音与 Voice Agent 行业深度日报 (${targetDate})`).trim(),
  summary: Array.isArray(rawDigest.summary) ? rawDigest.summary.map(String).filter(Boolean).slice(0, 3) : [],
  product_takeaway: Array.isArray(rawDigest.product_takeaway) ? rawDigest.product_takeaway.map(String).filter(Boolean).slice(0, 3) : [],
  highlights: sanitizedHighlights,
  competitor_updates: sanitizedCompetitors,
  thematic: sanitizedThematic,
  github_top5: sanitizedGithub,
  product_hunt_top5: sanitizedPh,
  generated_at: now.toISOString(),
  generated_by: `github-actions (${apiModel})`
};

store.updated_at = now.toISOString();
store.daily[targetDate] = finalIssue;
await atomicWriteJson(dataFile, store);

console.log(`Saved verified daily digest for ${targetDate}: highlights=${sanitizedHighlights.length}, competitors=${sanitizedCompetitors.length}, thematic_groups=${sanitizedThematic.length}, github=${sanitizedGithub.length}, ph=${sanitizedPh.length}`);
