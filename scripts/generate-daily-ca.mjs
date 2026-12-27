import fs from "node:fs";
import path from "node:path";
import { initializeApp, cert, getApps } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

const DEFAULT_PROMPT = `Target Date (IST): {{DATE}}

BPSC, UPSC, SSC, Banking ke liye {{DATE}} ka Current Affairs banao.
Response mein SIRF 3 fenced code blocks (\`\`\`text ... \`\`\`) do—koi extra intro/outro text nahi.

Code Block 1 (Events — har event "### " se start ho):
### Category: Topic Heading
• Point
[Static Connect]
• Fact
[Exam Pattern & Trap]
• Trap

Code Block 2 (Exam Traps):
### 40 MOST IMPORTANT EXAM TRAPS – {{DATE}}
1. Trap...

Code Block 3 (MCQs — strict parser format):
Q1. Question?
A) Opt A
B) Opt B
C) Opt C
D) Opt D
Answer: B
[Explanation:
• Point]`;

function getISTDateId() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(new Date());
}

function initFirebaseAdmin() {
  if (getApps().length) return getFirestore();

  const rawJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON || "";
  if (!rawJson.trim()) {
    throw new Error("FIREBASE_SERVICE_ACCOUNT_JSON secret missing hai.");
  }

  const serviceAccount = JSON.parse(rawJson);
  const projectId = process.env.FIREBASE_PROJECT_ID || serviceAccount.project_id;

  initializeApp({
    credential: cert(serviceAccount),
    projectId
  });

  return getFirestore();
}

async function loadPromptTemplate(db) {
  const filePath = path.resolve(process.cwd(), "config/ca_prompt.txt");
  if (fs.existsSync(filePath)) {
    const content = fs.readFileSync(filePath, "utf8").trim();
    if (content) return content;
  }

  try {
    const snap = await db.doc("admin_config/ai_ca_prompt").get();
    if (snap.exists && snap.data()?.promptTemplate) {
      return String(snap.data().promptTemplate).trim();
    }
  } catch (err) {
    console.warn("Firestore prompt fallback failed:", err.message);
  }

  return DEFAULT_PROMPT;
}

function parseMcqBlockText(raw) {
  const lines = String(raw || "").trim().split(/\r?\n/);
  const parsed = [];
  let cur = null;
  let mode = "question";
  let inBracket = false;

  const cleanBracket = (s) =>
    String(s || "").trim().replace(/^\[|\]$/g, "").trim();

  const pushCurrent = (q) => {
    if (q && q.options.length >= 2 && q.answer !== null) {
      parsed.push({
        question: q.question.trim(),
        options: q.options,
        answer: q.answer,
        explanation: cleanBracket(q.explanation)
      });
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();

    if (/^(?:Question\s*\d+[\)\.\:]|Q\s*\d+[\)\.\:])\s+/i.test(line)) {
      pushCurrent(cur);
      inBracket = false;
      cur = {
        question: line.replace(/^(?:Question\s*\d+[\)\.\:]|Q\s*\d+[\)\.\:])\s*/i, "").trim(),
        options: [],
        answer: null,
        explanation: ""
      };
      mode = "question";
      continue;
    }

    if (cur && inBracket) {
      const hasClose = line.endsWith("]");
      const body = hasClose ? line.slice(0, -1).trim() : line;
      if (body) {
        cur.explanation = cur.explanation ? `${cur.explanation}\n${body}` : body;
      }
      if (hasClose) inBracket = false;
      continue;
    }

    if (!line) continue;

    const optMatch = line.match(/^([A-Da-d])[\)\.\:]\s*(.+)/);
    const ansMatch = line.match(/^(?:Answer|Ans)[\:\-\s]+([A-Da-d])/i);
    const expMatch = line.match(/^(\[?\s*(?:Explanation|Exp|Note|Info)[\:\-\s]*)(.*)/i);

    if (optMatch && cur && cur.answer === null) {
      const idx = optMatch[1].toUpperCase().charCodeAt(0) - 65;
      cur.options[idx] = optMatch[2].trim();
      mode = "options";
    } else if (ansMatch && cur) {
      cur.answer = ansMatch[1].toUpperCase().charCodeAt(0) - 65;
    } else if (expMatch && cur) {
      const rest = expMatch[2].trim();
      cur.explanation = cleanBracket(rest);
      inBracket = expMatch[1].includes("[") && !rest.endsWith("]");
      mode = "explanation";
    } else if (cur && mode === "explanation") {
      cur.explanation = cur.explanation ? `${cur.explanation}\n${line}` : line;
    }
  }

  pushCurrent(cur);
  return parsed;
}

function parseThreeCodeBlocks(rawText) {
  const text = String(rawText || "");
  const blocks = [...text.matchAll(/```(?:[a-zA-Z0-9_-]+)?\s*\n([\s\S]*?)```/g)]
    .map((m) => m[1].trim());

  if (blocks.length < 3) {
    throw new Error(`Expected 3 code blocks from Gemini, got ${blocks.length}`);
  }

  return {
    eventsRaw: blocks[0],
    trapsRaw: blocks[1],
    mcqsRaw: blocks[2],
    mcqs: parseMcqBlockText(blocks[2])
  };
}

async function generateWithGemini(finalPrompt, apiKey) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${encodeURIComponent(apiKey)}`;

  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [{ text: finalPrompt }] }],
      generationConfig: {
        temperature: 0.3,
        maxOutputTokens: 8192
      }
    })
  });

  const data = await res.json();
  if (!res.ok) {
    throw new Error(data?.error?.message || `Gemini HTTP ${res.status}`);
  }

  const rawText = (data?.candidates?.[0]?.content?.parts || [])
    .map((p) => p.text || "")
    .join("\n");

  return parseThreeCodeBlocks(rawText);
}

async function main() {
  const geminiKey = (process.env.GEMINI_API_KEY || "").trim();
  if (!geminiKey) {
    throw new Error("GEMINI_API_KEY secret missing hai.");
  }

  const db = initFirebaseAdmin();
  const targetDate = (process.env.TARGET_DATE || "").trim() || getISTDateId();
  const template = await loadPromptTemplate(db);
  const finalPrompt = template.replaceAll("{{DATE}}", targetDate);

  console.log(`Generating Daily CA (3 code blocks) for ${targetDate} (IST)...`);
  const parsed = await generateWithGemini(finalPrompt, geminiKey);

  if (!parsed.mcqs.length) {
    console.warn("Warning: Code Block 3 se 0 MCQs parse hue; format check karein.");
  }

  const docPayload = {
    dateId: targetDate,
    eventsRaw: parsed.eventsRaw,
    trapsRaw: parsed.trapsRaw,
    mcqs: parsed.mcqs,
    generatedBy: "github-actions-3-codeblocks",
    updatedAt: Date.now()
  };

  await db.collection("daily_current_affairs").doc(targetDate).set(docPayload, { merge: true });
  console.log(`Saved daily_current_affairs/${targetDate} (${parsed.mcqs.length} MCQs) successfully.`);
}

main().catch((err) => {
  console.error("Daily CA generation failed:", err);
  process.exit(1);
});
