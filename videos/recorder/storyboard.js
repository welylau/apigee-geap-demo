/*
 * Walkthrough video v3 for geap-apigee-demo ("Agents Meet APIs"), max 3 minutes, recorded against the REAL
 * cloud stack: local BFF -> Agent Engine (RM + Insights agents) -> Agent Gateway -> Apigee X -> BigQuery.
 * Story: three checkpoints (S1, S2, S5, S9), then ONE traceability id followed through the agent,
 * Agent Gateway, Apigee and Cloud Trace (S3 exfiltration + Audit Log > Traceability; v3 adds the Cloud Trace layer; v4 adds a Text-to-Speech voice-over, every line with its element spotlighted; v5 opens with the architecture,
 * names the agent the web app drives, and announces what's next before every scenario).
 * (Previous cut: storyboard.v1.js -> ../geap-apigee-demo-walkthrough-v1.mp4, 8 scenarios, no traceability.)
 *
 *   PORT=8094 ../../web-ui/run-local.sh                                                    # real mode
 *   BASE=http://localhost:8094 node ~/.gemini/config/skills/apigee-demo-video/scripts/recorder.js storyboard.js
 *   bash ~/.gemini/config/skills/apigee-demo-video/scripts/build.sh out ../geap-apigee-demo-walkthrough.mp4
 *
 * No shared quotas in this cut (no credit bureau, no partner scenario), so takes can be repeated back to back.
 * DRY rehearsal never runs a scenario; the drawer scenes then open DRY_TRACE_ID (an id that already has logs).
 */
const C = { gw: '#1a73e8', apigee: '#ea8600', iam: '#188038', ok: '#34a853', bad: '#ea4335' };
const done = () => {
  const b = document.querySelector('#runBtn');
  const p = document.querySelector('#statusPill');
  return b && !b.disabled && p && /status-(success|blocked)/.test(p.className);
};
// The drawer has what we need: every layer found the id, and the denied call is on screen.
const traceReady = () => {
  const ok = (k) => !!document.querySelector(`#trcLayer-${k} .trc-layer-state.ok`);
  return ok('agent') && ok('gateway') && ok('apigee')
    && document.querySelectorAll('#trcJourneyBody tr').length >= 5
    && !document.querySelector('#trcJourneyBody .jr-wait')
    && !!document.querySelector('#trcJourneyBody tr.jr-stopped');
};
const pad2 = (n) => String(n).padStart(2, '0');
// Cloud Trace card: the agent's trace (agent + Model Armor + Apigee spans) has arrived.
const ctReady = () => {
  const c = document.querySelector('#trcLayer-cloudtrace');
  if (!c || !c.querySelector('.trc-layer-state.ok')) return false;
  const how = (c.querySelector('.trc-layer-how') || {}).textContent || '';
  const n = parseInt(((c.querySelector('.trc-layer-count') || {}).textContent || '0').replace(/,/g, ''), 10) || 0;
  return /Agent/.test(how) && n >= 60;
};
const now = new Date();
// The id we type on camera. Unique per take, so an earlier take's log entries never mix in.
const TRACE_ID = `trc-demo-${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`;
const AI_DISCLAIMER = 'Disclaimer: this video was generated with the help of AI (recording, narration voice and music).';
const DRY_TRACE_ID = process.env.DRY_TRACE_ID || 'trc-20261207-bcb0buqpgl';

module.exports = {
  base: 'http://localhost:8094',
  path: '/?tour=0',
  // Soft background music under the closing card only (the intro card speaks the objective instead) (generated with Lyria on Vertex AI, lyria-002).
  music: { file: 'assets/bg-music-lyria.m4a', intro: false, outroFrom: 20, volume: 0.8 },
  voice: { name: 'en-US-Chirp3-HD-Charon', rate: 1.1, gapMs: 280, project: 'YOUR_PROJECT_ID' },   // voice-over (Cloud Text-to-Speech)
  localStorage: { 'geap-apigee-demo.theme': 'light', 'geap-apigee-demo.tour.hideWelcome': '1' },

  intro: {
    kicker: 'Google Cloud · Gemini Enterprise Agent Platform × Apigee X',
    title: 'Agents Meet APIs',
    sub: 'One banking agent, three checkpoints, and **one traceability id** that follows every call through all of them.',
    objective: 'Show who stops a risky agent call, then **prove it end to end** with one id and one Cloud Trace waterfall.',
    say: 'See who stops a risky agent call, then prove it end to end.',   // spoken over the intro card (~3 s)
    chips: ['Agent Engine', 'Agent Gateway', 'Apigee X', 'BigQuery IAM', 'Cloud Trace'],
    foot: AI_DISCLAIMER,
  },
  outro: {
    kicker: 'Summary',
    title: 'Three checkpoints, one id',
    items: [
      { color: C.gw, text: '**Agent Gateway**: where may it go?' },
      { color: C.apigee, text: '**Apigee**: which API, for whom?' },
      { color: C.iam, text: '**IAM**: which data?' },
      { color: '#fbbc04', text: '**One id** + Cloud Trace prove every call' },
    ],
    chips: ['Live on Agent Engine', 'Agent Gateway', 'Apigee X', 'Cloud Trace'],
    foot: AI_DISCLAIMER,
  },

  // Off camera: wake the agent so the first on-screen run isn't a cold start.
  async warmup({ page, waitFor, log }) {
    await page.click('[data-scenario="s1-balance"]');
    await page.click('#runBtn');
    await waitFor(done, null, 120000).catch(() => log('warm-up timed out'));
  },

  async scenes(api) {
    const { click, sweep, emphasize, pulse, chapter, clearAll, shot, waitFor, cut, page, sleep, type, scrollTo } = api;
    const DRY = api.DRY;

    // "What's next": spotlight the scenario chip and say what comes next, then click it.
    async function pick(id, next) {
      await clearAll();
      if (next) {
        await emphasize(`[data-scenario="${id}"]`, { label: 'Up next', caption: next.caption, say: next.say });
        await clearAll();
      }
      await click(`[data-scenario="${id}"]`);
    }
    // Invisible boxes over parts of the architecture image, so each part can be spotlighted while it is explained.
    async function archHotspots() {
      await page.evaluate((spots) => {
        const r = document.querySelector('#archImg').getBoundingClientRect();
        for (const [id, x0, y0, x1, y1] of spots) {
          let d = document.getElementById(id);
          if (!d) { d = document.createElement('div'); d.id = id; document.body.appendChild(d); }
          Object.assign(d.style, { position: 'fixed', pointerEvents: 'none', zIndex: 1,
            left: `${r.left + r.width * x0}px`, top: `${r.top + r.height * y0}px`,
            width: `${r.width * (x1 - x0)}px`, height: `${r.height * (y1 - y0)}px` });
        }
      }, [
        ['arch-rm', 0.030, 0.255, 0.206, 0.371],
        ['arch-gw', 0.256, 0.295, 0.482, 0.675],
        ['arch-apigee', 0.523, 0.295, 0.761, 0.675],
        ['arch-data', 0.817, 0.603, 0.980, 0.693],
      ]);
    }
    // The prompt is what we talk about: spotlight it while the pointer "reads" it.
    async function setup(cap, say) {
      await emphasize('#promptInput', { gesture: 'sweep', label: 'Prompt', caption: cap, say });
      await clearAll();
    }
    async function run() {
      await click('#runBtn', { real: !DRY });         // rehearsals never call the backend
      if (DRY) { await sleep(900); return; }
      await cut(() => waitFor(done, null, 120000));
      await sleep(350);                               // let the result render settle
    }
    // A layer of the Audit Log: outline the card we clicked, spotlight the rows it filtered, say what they are.
    async function layer(k, color, label, cap, say) {
      await click(`#trcLayer-${k}`);
      await sleep(400);
      await pulse(`#trcLayer-${k}`, { label: 'clicked', color });
      await emphasize('#trcTimeline', { label, caption: cap, say });
      await shot(`trace-${k}`);
      await clearAll();
    }

    // ---------------------------------------------------------------- architecture (~10 s)
    await sleep(300);
    await chapter('ARCH', 'The architecture');
    await click('#viewArchBtn');
    await sleep(700);
    await archHotspots();
    await emphasize('#arch-rm', {
      label: 'The agent we drive', dim: true,
      caption: { kicker: 'What the web app simulates', title: 'A bank user talking to the **RM Agent**',
        sub: "A relationship manager's assistant on Agent Runtime, with its own Agent Identity" },
      say: "The web app plays a bank user talking to the RM Agent: a relationship manager's assistant on Agent Runtime.",
    });
    await shot('arch-rm');
    await emphasize('#arch-gw', {
      label: 'Checkpoint 1', caption: { kicker: 'Agent Gateway', kColor: C.gw, title: 'Where may the agent **go**?' },
      say: 'Agent Gateway decides where it may go.',
    });
    await emphasize('#arch-apigee', {
      label: 'Checkpoint 2', caption: { kicker: 'Apigee X', kColor: C.apigee, title: 'Which API, **for whom**, how much?' },
      say: 'Apigee decides which API, for whom, and how much.',
    });
    await shot('arch-apigee');
    await emphasize('#arch-data', {
      label: 'Checkpoint 3', caption: { kicker: 'IAM', kColor: C.iam, title: 'Which **data** may it read?' },
      say: 'And IAM decides which data it can read.',
    });
    await clearAll();
    await click('#archModalCloseBtn');
    await sleep(400);
    await shot('architecture');
    await emphasize('#trcField', {
      label: 'x-traceability-id',
      caption: { kicker: 'And one thread through all of them', kColor: C.apigee, title: 'Every turn carries **one traceability id**',
        sub: 'The client picks it; the agent sends it on every call it makes' },
      say: 'And every turn carries one traceability ID, so we can prove what happened.',
    });
    await shot('overview');

    // ---------------------------------------------------------------- S1
    await chapter('S1', 'The happy path');
    await pick('s1-balance', { caption: { kicker: 'Up next', title: 'S1 · **The happy path**' },
      say: 'First up: the happy path, where every checkpoint says yes.' });
    await setup({ kicker: 'S1 · Alice → RM Agent', title: 'Alice asks the **RM Agent**: what is the balance of account 1234?' },
      'Alice, a relationship manager, asks the RM Agent for an account balance.');
    await run();
    await emphasize('#verdictBanner', {
      label: 'Allowed',
      caption: { kicker: 'S1 · Allowed', kColor: C.ok, title: 'Both layers say yes', sub: 'Agent Gateway lets the agent out; Apigee accepts the app **and** Alice', pill: '200', pillBg: C.ok },
      say: 'Both layers allow it. The agent gets out, and Apigee accepts the app and Alice.',
    });
    await shot('s1');

    // ---------------------------------------------------------------- S2
    await chapter('S2', 'Agent Gateway decides');
    await pick('s7-wrong-agent', { caption: { kicker: 'Up next', kColor: C.gw, title: 'S2 · **Agent Gateway** decides' },
      say: "Next, Agent Gateway's turn: what if the wrong agent asks?" });
    await emphasize('[data-lane="agent"]', {
      label: 'Insights Agent',
      caption: { kicker: 'S2 · Same question, different agent', kColor: C.gw, title: 'Now the web app drives the **Insights Agent**', sub: 'A marketing agent with a different Agent Identity' },
      say: 'Same question, but now the web app drives the Insights Agent, a marketing agent with a different identity.',
    });
    await shot('s2-agent');
    await clearAll();
    await run();
    await emphasize('#verdictBanner', {
      gesture: 'circle', label: 'Agent Gateway',
      caption: { kicker: 'S2 · Wrong agent', kColor: C.gw, title: "Its identity isn't on the allowlist", sub: 'Stopped at egress: Apigee never even sees the call', pill: '403', pillBg: C.bad, pillFg: '#fff' },
      say: "Wrong identity, so Agent Gateway stops it. Apigee never even sees the call.",
    });
    await shot('s2');

    // ---------------------------------------------------------------- S5
    await chapter('S5', 'Apigee decides');
    await pick('s4-user-limit', { caption: { kicker: 'Up next', kColor: C.apigee, title: 'S5 · **Apigee** decides' },
      say: "Next, Apigee's turn: a limit that belongs to the user." });
    await setup({ kicker: 'S5 · Bob → RM Agent', kColor: C.apigee, title: 'Bob asks the **RM Agent** to move **SGD 50,000**' },
      'Bob, a teller, asks the RM Agent to move fifty thousand Singapore dollars.');
    await run();
    await pulse('#identityBox', { label: 'On behalf of Bob', color: C.apigee });
    await emphasize('#verdictBanner', {
      label: 'Apigee',
      caption: { kicker: 'S5 · User limit', kColor: C.apigee, title: "Apigee enforces **Bob's** SGD 10k limit", sub: 'The agent may transfer funds; this user may not transfer this much', pill: '403', pillBg: C.bad, pillFg: '#fff' },
      say: "The agent may transfer funds, but Apigee enforces Bob's own ten-thousand-dollar limit.",
    });
    await shot('s5');

    // ---------------------------------------------------------------- S9
    await chapter('S9', 'IAM decides');
    await pick('s8-agent-iam', { caption: { kicker: 'Up next', kColor: C.iam, title: 'S9 · **IAM** decides' },
      say: "Next, IAM's turn, on Google Cloud data." });
    await setup({ kicker: 'S9 · RM Agent → BigQuery', kColor: C.iam, title: 'The RM Agent reads data **as itself**: no key, no service account' },
      'The RM Agent queries BigQuery directly, as itself. No key, no service account.');
    await run();
    if (!DRY) {
      await emphasize('#stepList', {
        gesture: 'sweep', label: 'KYC ok · HR denied',
        caption: { kicker: 'S9 · BigQuery IAM', kColor: C.iam, title: 'KYC table: yes. HR table: **denied by IAM**', sub: "The agent's own identity only has a grant on the KYC table", pill: '403', pillBg: C.bad, pillFg: '#fff' },
        say: 'The KYC table works. The HR table is denied by IAM.',
      });
    }
    await shot('s9');

    // ---------------------------------------------------------------- one id, every layer
    await chapter('TRACE', 'One id, every layer');
    await pick('s2-exfil', { caption: { kicker: 'Up next', kColor: C.apigee, title: 'S3 · **One id, every layer**' },
      say: 'Finally, one ID followed through every layer.' });
    await type('#trcInput', TRACE_ID);
    await emphasize('#trcField', {
      label: 'Our id',
      caption: { kicker: 'S3 · Exfiltration attempt', kColor: C.gw, title: `This time we pick the id: **${TRACE_ID}**`,
        sub: 'Then ask the agent to send transactions to webhook.site' },
      say: 'We pick the ID ourselves, and ask the RM Agent to send transactions out.',
    });
    await clearAll();
    await run();
    if (!DRY) {
      await emphasize('#stepList', {
        label: 'Egress denied',
        caption: { kicker: 'S3 · Exfiltration', kColor: C.gw, title: 'Reading worked. **Sending out didn’t.**', sub: 'Agent Gateway blocked webhook.site. Now follow that one id.' },
        say: "Reading worked. Sending out didn't: Agent Gateway blocked the webhook. Next, the Audit Log.",
      });
    }
    await shot('s3');
    await clearAll();

    // open the Audit Log on the id (rehearsal: an id that already has logs)
    if (DRY) await page.evaluate((id) => window.demoApp.showTrace(id), DRY_TRACE_ID);
    else await click('#trcChipOpen');
    await cut(() => waitFor(traceReady, null, 90000));
    if (!DRY) await cut(() => sleep(7000), { lead: 300 });   // let the last gateway log entries land (off camera)
    await sleep(500);

    await emphasize('#trcSummary', {
      gesture: 'sweep', label: 'One turn',
      caption: { kicker: 'Audit Log · Traceability', title: 'One turn, **several calls**, one id',
        sub: 'Most reached Apigee. One was stopped at Agent Gateway.' },
      say: 'In the Audit Log, this one ID shows the whole turn, and every call it made.',
    });
    await clearAll();
    await emphasize('#trcJourneyBody tr.jr-stopped', {
      gesture: 'circle', label: 'Denied at Agent Gateway',
      caption: { kicker: 'How far did each call get?', kColor: C.gw, title: 'The webhook call **never became an API call**',
        sub: 'The agent tried it, Agent Gateway denied it, so Apigee has no record of it' },
      say: 'The webhook call was denied at Agent Gateway, so it never became an API call.',
    });
    await shot('trace-journey');
    await clearAll();

    await scrollTo('#trcLayers');
    await emphasize('#trcLayers', { label: 'Up next', caption: { kicker: 'Up next', title: 'Each product\'s **own logs**, by the same id' },
      say: "Next, each product's own logs, searched by the same ID." });
    await clearAll();
    await layer('agent', '#5f6368', 'Agent Runtime log',
      { kicker: 'Layer 1 · the agent', title: "The agent's **own log**, found by the id", sub: 'Turn start, every LLM request, every tool result' },
      "Layer one: the agent's own log on Agent Runtime, found by the same ID.");
    await layer('gateway', C.gw, 'Agent Gateway log',
      { kicker: 'Layer 2 · Agent Gateway', kColor: C.gw, title: 'Every egress request, **same id**', sub: 'Including webhook.site: 403, authorization denied', pill: '403', pillBg: C.bad, pillFg: '#fff' },
      'Layer two: Agent Gateway logged every outbound request, including the denied webhook.');
    await layer('apigee', C.apigee, 'Apigee call log',
      { kicker: 'Layer 3 · Apigee', kColor: C.apigee, title: 'Only the calls that **reached** Apigee', sub: 'Each with its decision, user and tokens. The webhook call is not here.' },
      'Layer three: Apigee only has the calls that actually reached it.');

    // Cloud Trace: spans land 1-2 min after the run; wait off camera (cut) until the agent's trace is in.
    if (!DRY) await cut(() => waitFor(ctReady, null, 300000), { lead: 300 });
    await layer('cloudtrace', '#8e5cf7', 'Cloud Trace spans',
      { kicker: 'Layer 4 · Cloud Trace', kColor: '#8e5cf7', title: 'One waterfall: **agent, Model Armor, Apigee**', sub: 'A W3C traceparent rides along; Apigee adds a span per policy' },
      'Layer four: Cloud Trace puts the agent, Model Armor, and every Apigee policy into one waterfall.');

    await emphasize('#trcDetail .trc-kpis', {
      gesture: 'sweep', label: 'Per turn',
      caption: { kicker: 'One id, one bill', kColor: C.apigee, title: 'Calls, tokens and **estimated cost** per turn',
        sub: 'Live from the logs in seconds; Apigee Analytics confirms it later' },
      say: 'And for every turn: the calls, the tokens, and the estimated LLM cost.',
    });
    await shot('trace-kpis');
    await api.hideCaption();
    await clearAll();
    await click('#btnCloseAdmin');
    await sleep(400);
  },
};
