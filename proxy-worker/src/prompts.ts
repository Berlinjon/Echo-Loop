/**
 * 各 Echo Loop AI 端点的提示词构建器。
 *
 * 输出 JSON 字段严格对齐客户端 Dart 模型（`SentenceTranslation`、`SentenceAnalysis`、
 * `SenseGroupResult`、`DictionaryEntry`、`MultiWordDictionaryEntry`、`RetellReviewEvaluation`）。
 */

import type { ChatCompletionMessage } from "./llm";

function resolveTargetLanguageLabel(targetLanguage?: string): string {
  const normalized = (targetLanguage ?? "zh-CN").trim();
  return normalized.length > 0 ? normalized : "zh-CN";
}

export function buildTranslateMessages(params: {
  text: string;
  previousText?: string;
  nextText?: string;
  targetLanguage?: string;
}): ChatCompletionMessage[] {
  const lang = resolveTargetLanguageLabel(params.targetLanguage);
  const contextLines: string[] = [];
  if (params.previousText) {
    contextLines.push(`Previous sentence (context only): ${params.previousText}`);
  }
  if (params.nextText) {
    contextLines.push(`Next sentence (context only): ${params.nextText}`);
  }
  contextLines.push(`Target sentence to translate: ${params.text}`);

  return [
    {
      role: "system",
      content:
        `You are a professional English translator. Translate ONLY the target English sentence into natural, accurate ${lang}. ` +
        "Output ONLY the translation text with no quotes, no explanation, and no markdown.",
    },
    {
      role: "user",
      content: contextLines.join("\n"),
    },
  ];
}

export function buildAnalyzeMessages(params: {
  text: string;
  targetLanguage?: string;
}): ChatCompletionMessage[] {
  const lang = resolveTargetLanguageLabel(params.targetLanguage);
  return [
    {
      role: "system",
      content:
        `You are an experienced English listening and grammar coach explaining sentences in ${lang}. ` +
        "Return a valid JSON object matching this exact schema:\n" +
        '{\n' +
        '  "grammar": [{"point": "short grammar label", "note": "clear plain-language explanation"}],\n' +
        '  "vocabulary": [{"term": "word or phrase from sentence", "note": "meaning in context and common collocation"}],\n' +
        '  "listening": [{"phrase": "word or phrase from sentence", "note": "linking, weak form, reduction or pronunciation tip"}]\n' +
        "}\n" +
        "Provide 1-3 grammar items, 1-4 vocabulary items, and 1-3 listening items. All explanations must be in " +
        `${lang}. Output JSON only.`,
    },
    {
      role: "user",
      content: `Sentence: ${params.text}`,
    },
  ];
}

export function buildSenseGroupsMessages(params: {
  text: string;
}): ChatCompletionMessage[] {
  return [
    {
      role: "system",
      content:
        "You split an English sentence into natural spoken sense groups (chunks) at two granularities without altering, omitting, or adding any words.\n" +
        "Return a valid JSON object matching this exact schema:\n" +
        '{\n' +
        '  "medium": ["chunk 1", "chunk 2"],\n' +
        '  "fine": ["smaller chunk 1", "smaller chunk 2", "smaller chunk 3"]\n' +
        "}\n" +
        "Joining medium chunks (with spaces) must reconstruct the original sentence; same for fine chunks. Output JSON only.",
    },
    {
      role: "user",
      content: `Sentence: ${params.text}`,
    },
  ];
}

export function buildLookupWordMessages(params: {
  query: string;
  targetLanguage?: string;
}): ChatCompletionMessage[] {
  const lang = resolveTargetLanguageLabel(params.targetLanguage);
  return [
    {
      role: "system",
      content:
        `You are a learner-friendly English dictionary explaining words in ${lang}. ` +
        "Return a valid JSON object matching this exact schema:\n" +
        "{\n" +
        '  "headword": "base form of word",\n' +
        '  "pronunciation": {"uk": "/.../", "us": "/.../"},\n' +
        '  "meanings": [{\n' +
        '    "partOfSpeech": "n./v./adj./adv./prep.",\n' +
        '    "translation": ["natural translation 1"],\n' +
        '    "definition": "concise English definition",\n' +
        '    "usageNote": "register/grammar/nuance note in target language or empty string",\n' +
        '    "examples": [{"sentence": "English example", "translation": "translated example"}],\n' +
        '    "synonyms": ["synonym"],\n' +
        '    "antonyms": ["antonym"]\n' +
        "  }],\n" +
        '  "commonExpressions": [{"expression": "collocation or idiom", "type": "collocation|idiom|phrasal verb", "meaning": "meaning in target language", "example": {"sentence": "English example", "translation": "translated example"}}],\n' +
        '  "wordFamily": [{"word": "related word", "partOfSpeech": "n./v./adj.", "meaning": "short meaning in target language", "example": {"sentence": "English example", "translation": "translated example"}}],\n' +
        '  "forms": [{"form": "inflected form", "label": "form label in target language"}],\n' +
        '  "etymology": "brief etymology note in target language or empty string",\n' +
        '  "learnerTips": ["practical tip in target language"]\n' +
        "}\n" +
        `All translations, notes, labels, and tips must be in ${lang}. Output JSON only.`,
    },
    {
      role: "user",
      content: `Word: ${params.query}`,
    },
  ];
}

export function buildLookupPhraseMessages(params: {
  query: string;
  targetLanguage?: string;
}): ChatCompletionMessage[] {
  const lang = resolveTargetLanguageLabel(params.targetLanguage);
  return [
    {
      role: "system",
      content:
        `You are an English phrase and idiom coach explaining multi-word expressions in ${lang}. ` +
        "Return a valid JSON object matching this exact schema:\n" +
        "{\n" +
        '  "originalExpression": "the queried phrase",\n' +
        '  "naturalness": "correction note in target language if unnatural, otherwise empty string",\n' +
        '  "category": "phrasal verb / collocation / idiom / expression in target language",\n' +
        '  "pronunciationTips": ["linking/stress tip in target language"],\n' +
        '  "keyPoints": [{"point": "key takeaway in target language", "sentence": "English example", "translation": "translated example"}],\n' +
        '  "meanings": [{"translation": ["natural translation"], "examples": [{"sentence": "English example", "translation": "translated example"}]}],\n' +
        '  "similarExpressions": [{"expression": "alternative English phrase", "difference": "nuance in target language", "sentence": "English example", "translation": "translated example"}],\n' +
        '  "background": "optional background note in target language or empty string"\n' +
        "}\n" +
        `All explanations and translations must be in ${lang}. Output JSON only.`,
    },
    {
      role: "user",
      content: `Expression: ${params.query}`,
    },
  ];
}

export function buildEvaluateReviewBasicMessages(params: {
  transcript: string;
  originalText: string;
}): ChatCompletionMessage[] {
  return [
    {
      role: "system",
      content:
        "You grade how accurately a learner retold an English passage based on meaning coverage and clarity.\n" +
        'Return a valid JSON object with a single field: {"rating": "keepTrying" | "fair" | "good" | "excellent" | "perfect"}.\n' +
        "Output JSON only.",
    },
    {
      role: "user",
      content: `Original passage:\n${params.originalText}\n\nLearner retell transcript:\n${params.transcript}`,
    },
  ];
}

export function buildEvaluateReviewDetailedMessages(params: {
  transcript: string;
  originalText: string;
  targetLanguage?: string;
}): ChatCompletionMessage[] {
  const lang = resolveTargetLanguageLabel(params.targetLanguage);
  return [
    {
      role: "system",
      content:
        `You evaluate an English learner's spoken retelling against the original passage, writing feedback in ${lang}.\n` +
        "Return a valid JSON object matching this exact schema:\n" +
        "{\n" +
        '  "keyPoints": [{\n' +
        `    "keyPoint": "standalone summary of key point in ${lang}",\n` +
        '    "original": "exact excerpt from original English passage or empty string if added",\n' +
        '    "transcript": "exact excerpt from learner transcript or empty string if missed",\n' +
        '    "status": "covered" | "partial" | "missed" | "distorted" | "added",\n' +
        `    "feedback": "brief feedback in ${lang} or empty string"\n` +
        "  }],\n" +
        '  "corrections": [{\n' +
        '    "type": "grammar" | "wordChoice" | "redundancy" | "phrasing" | "cohesion",\n' +
        '    "transcript": "problematic fragment from learner transcript",\n' +
        '    "correction": "natural spoken English improvement",\n' +
        `    "explanation": "short explanation in ${lang}"\n` +
        "  }],\n" +
        `  "summary": "overall evaluation in ${lang}",\n` +
        `  "suggestion": "single highest-value next-step suggestion in ${lang}",\n` +
        '  "rating": "poor" | "fair" | "good" | "excellent" | "perfect"\n' +
        "}\n" +
        "Output JSON only.",
    },
    {
      role: "user",
      content: `Original passage:\n${params.originalText}\n\nLearner retell transcript:\n${params.transcript}`,
    },
  ];
}

export function buildSentenceChatMessages(params: {
  history: Array<{ role: string; content: string }>;
  context?: Record<string, unknown>;
  targetLanguage?: string;
}): ChatCompletionMessage[] {
  const lang = resolveTargetLanguageLabel(params.targetLanguage);
  const sentence =
    typeof params.context?.sentence === "string" ? params.context.sentence : "";
  const passage =
    typeof params.context?.passage === "string" ? params.context.passage : "";

  const systemParts = [
    `You are Echo Loop's English learning assistant. Answer concisely and clearly in ${lang} unless the user asks for another language.`,
  ];
  if (sentence) {
    systemParts.push(`Current sentence being studied:\n"${sentence}"`);
  }
  if (passage) {
    systemParts.push(`Surrounding passage context:\n${passage}`);
  }

  const messages: ChatCompletionMessage[] = [
    { role: "system", content: systemParts.join("\n\n") },
  ];

  for (const item of params.history) {
    const role = item.role === "assistant" ? "assistant" : "user";
    if (typeof item.content === "string" && item.content.trim().length > 0) {
      messages.push({ role, content: item.content });
    }
  }

  return messages;
}
