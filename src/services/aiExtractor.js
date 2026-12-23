const { GoogleGenerativeAI } = require('@google/generative-ai');

let pdfLibModule = null;
try {
  pdfLibModule = require('pdf-lib');
} catch (_) {
  pdfLibModule = null;
}

const DEFAULT_MODEL_CANDIDATES = [
  'gemini-3.5-flash-lite',
  'gemini-flash-lite-latest',
  'gemini-3.1-flash-lite',
  'gemini-3.5-flash',
  'gemini-3.6-flash',
  'gemini-3.7-flash',
  'gemini-3.8-flash',
  'gemini-flash-latest',
];

const MODEL_CACHE_TTL_MS = 30 * 60 * 1000;
const MAX_INLINE_PDF_BYTES = 19 * 1024 * 1024;
const MAX_FILE_API_PDF_BYTES = 50 * 1024 * 1024;
const DEFAULT_PDF_PAGES_PER_CHUNK = Math.max(1, Number(process.env.GEMINI_PDF_PAGES_PER_CHUNK || 5));
const DEFAULT_TEXT_CHUNK_CHARS = Math.max(2000, Number(process.env.GEMINI_TEXT_CHUNK_CHARS || 12000));
const DEFAULT_CHUNK_CONCURRENCY = Math.max(1, Math.min(5, Number(process.env.GEMINI_CHUNK_CONCURRENCY || 3)));

let cachedModels = {
  apiKeyPrefix: null,
  expiresAt: 0,
  models: [],
};
let lastWorkingModel = {
  apiKeyPrefix: null,
  model: null,
};
const unavailableModels = new Set();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Executa tarefas assíncronas com limite de concorrência preservando a ordem dos resultados.
 */
async function mapWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;

  const runner = async () => {
    while (true) {
      const idx = nextIndex;
      nextIndex += 1;
      if (idx >= items.length) break;
      results[idx] = await worker(items[idx], idx);
    }
  };

  const workers = [];
  const workerCount = Math.min(concurrency, items.length);
  for (let i = 0; i < workerCount; i++) {
    workers.push(runner());
  }
  await Promise.all(workers);
  return results;
}

/**
 * Remove marcadores de página inseridos pelo pdf-parse v2 (ex.: "-- 1 of 29 --")
 * e caracteres de controle para medir se o PDF realmente tem camada de texto.
 */
function stripPdfPageMarkers(text) {
  return String(text || '')
    .replace(/\f/g, '\n')
    .replace(/^\s*--\s*\d+\s+of\s+\d+\s*--\s*$/gim, '')
    .trim();
}

/**
 * Divide texto extenso em blocos respeitando quebras de linha para evitar MAX_TOKENS.
 */
function splitTextIntoChunks(text, maxChars = DEFAULT_TEXT_CHUNK_CHARS) {
  if (!text || text.length <= maxChars) {
    return [text];
  }

  const lines = text.split('\n');
  const chunks = [];
  let current = '';

  for (const line of lines) {
    if (current.length > 0 && current.length + line.length + 1 > maxChars) {
      chunks.push(current);
      current = line;
    } else if (line.length > maxChars) {
      if (current.length > 0) {
        chunks.push(current);
        current = '';
      }
      for (let i = 0; i < line.length; i += maxChars) {
        chunks.push(line.slice(i, i + maxChars));
      }
    } else {
      current = current.length > 0 ? `${current}\n${line}` : line;
    }
  }

  if (current.length > 0) {
    chunks.push(current);
  }

  return chunks;
}

async function buildPdfSubsetBuffer(srcDoc, startZeroBased, endExclusive) {
  const { PDFDocument } = pdfLibModule;
  const chunkDoc = await PDFDocument.create();
  const pageIndices = [];
  for (let p = startZeroBased; p < endExclusive; p++) {
    pageIndices.push(p);
  }
  const copiedPages = await chunkDoc.copyPages(srcDoc, pageIndices);
  copiedPages.forEach((page) => chunkDoc.addPage(page));
  const bytes = await chunkDoc.save();
  return Buffer.from(bytes);
}

function classifyGeminiError(err) {
  const message = String(err?.message || err || '');
  const status = err?.status || err?.statusCode || null;

  if (
    status === 402 ||
    /\[402\b|Payment Required|prepayment credits are depleted|billing/i.test(message)
  ) {
    return {
      fatal: true,
      retryable: false,
      userMessage:
        'Créditos/faturamento da API do Gemini esgotados (erro 402). Verifique o billing no Google AI Studio.',
      rawMessage: message,
    };
  }

  if (
    status === 401 ||
    status === 403 ||
    /\[401\b|\[403\b|API_KEY_INVALID|API key not valid|PERMISSION_DENIED|unregistered callers/i.test(
      message
    )
  ) {
    return {
      fatal: true,
      retryable: false,
      userMessage:
        'Chave da API do Gemini inválida ou sem permissão (erro 401/403). Verifique GEMINI_API_KEY no .env.',
      rawMessage: message,
    };
  }

  if (
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    /\[429\b|\[500\b|\[502\b|\[503\b|\[504\b|high demand|Service Unavailable|RESOURCE_EXHAUSTED|temporarily unavailable|overloaded/i.test(
      message
    )
  ) {
    return {
      fatal: false,
      retryable: true,
      userMessage:
        'A API do Gemini está temporariamente sobrecarregada ou com limite de taxa atingido (429/503).',
      rawMessage: message,
    };
  }

  if (
    status === 404 ||
    /\[404\b|not found|no longer available|not supported for generateContent/i.test(message)
  ) {
    return {
      fatal: false,
      retryable: false,
      notFound: true,
      userMessage: 'Modelo do Gemini não encontrado ou descontinuado (404).',
      rawMessage: message,
    };
  }

  return {
    fatal: false,
    retryable: false,
    userMessage: `Falha na comunicação com a API do Gemini: ${message}`,
    rawMessage: message,
  };
}

/**
 * Consulta ListModels para descobrir modelos de texto flash/flash-lite realmente disponíveis
 * para a chave atual (evita falhas 404 quando o Google aposenta versões antigas).
 */
async function discoverAvailableModels(apiKey) {
  const keyPrefix = apiKey.slice(0, 12);
  if (
    cachedModels.apiKeyPrefix === keyPrefix &&
    Date.now() < cachedModels.expiresAt &&
    cachedModels.models.length > 0
  ) {
    return cachedModels.models;
  }

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`,
      { signal: controller.signal }
    );
    clearTimeout(timeout);

    if (!res.ok) {
      return [];
    }

    const data = await res.json();
    const rawModels = Array.isArray(data?.models) ? data.models : [];

    const candidates = rawModels
      .filter(
        (m) =>
          Array.isArray(m.supportedGenerationMethods) &&
          m.supportedGenerationMethods.includes('generateContent') &&
          typeof m.name === 'string' &&
          /^models\/gemini-/i.test(m.name) &&
          !/embedding|imagen|image|veo|tts|audio|live|computer-use|robotics|deep-research|transcribe|nano-banana|customtools/i.test(
            m.name
          )
      )
      .map((m) => m.name.replace(/^models\//, ''));

    // Prioriza flash-lite recentes (rápidos, estáveis e menos sujeitos a 503), depois flash recentes, depois pro
    const score = (name) => {
      let s = 0;
      const liteMatch = name.match(/^gemini-(\d+)(?:\.(\d+))?-flash-lite$/i);
      const flashMatch = name.match(/^gemini-(\d+)(?:\.(\d+))?-flash$/i);

      if (liteMatch) {
        const [, maj, min] = liteMatch;
        s += 1000 + Number(maj) * 20 + Number(min || 0);
        if (Number(maj) <= 2) s -= 400;
      } else if (name === 'gemini-flash-lite-latest') {
        s += 980;
      } else if (flashMatch) {
        const [, maj, min] = flashMatch;
        s += 800 + Number(maj) * 20 + Number(min || 0);
        if (Number(maj) <= 2) s -= 400;
      } else if (name === 'gemini-flash-latest') {
        s += 780;
      } else if (/flash-lite/i.test(name)) {
        s += 600;
      } else if (/flash/i.test(name)) {
        s += 500;
      } else if (/pro/i.test(name)) {
        s += 300;
      }
      if (/preview|exp/i.test(name)) s -= 200;
      return s;
    };

    const sorted = Array.from(new Set(candidates)).sort((a, b) => score(b) - score(a));

    if (sorted.length > 0) {
      cachedModels = {
        apiKeyPrefix: keyPrefix,
        expiresAt: Date.now() + MODEL_CACHE_TTL_MS,
        models: sorted,
      };
    }

    return sorted;
  } catch (err) {
    console.warn('Não foi possível consultar ListModels do Gemini:', err.message);
    return [];
  }
}

function parseDomainsFromAIResponse(rawText) {
  if (!rawText) return [];

  const cleaned = rawText
    .replace(/```[\s\S]*?```/g, (block) =>
      block.replace(/^```[^\n]*\n?/, '').replace(/```$/, '')
    )
    .replace(/`/g, '');

  const results = [];
  const lines = cleaned.split(/\r?\n/);

  for (const rawLine of lines) {
    const tokens = rawLine
      .replace(/^\s*(?:[-*•]+|\d+[.)])\s*/, '')
      .split(/[\s,;]+/);

    for (const token of tokens) {
      let candidate = token
        .trim()
        .toLowerCase()
        .replace(/^[("'\[<]+/, '')
        .replace(/[)"'\]>.,;:!?]+$/, '');

      if (!candidate) continue;

      candidate = candidate.replace(/^h[tx]{2}ps?:\/\//i, '');
      candidate = candidate.split(/[/?#]/)[0];
      if (candidate.includes('@')) continue;
      candidate = candidate.replace(/:\d+$/, '');
      candidate = candidate.replace(/^\.+|\.+$/g, '');

      if (candidate.includes('.') && candidate.length > 3) {
        results.push(candidate);
      }
    }
  }

  return Array.from(new Set(results));
}

async function runGeminiCall({
  genAI,
  keyPrefix,
  modelNames,
  safetySettings,
  requestContent,
  modeLabel,
}) {
  let lastClassifiedError = null;

  for (let i = 0; i < modelNames.length; i++) {
    const name = modelNames[i];
    const hasMoreModels = i < modelNames.length - 1;
    const model = genAI.getGenerativeModel({
      model: name,
      safetySettings,
      generationConfig: {
        temperature: 0,
        maxOutputTokens: 65536,
      },
    });
    const maxAttempts = hasMoreModels ? 1 : 2;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        console.log(`Chamando modelo Gemini: ${name} (modo: ${modeLabel})...`);
        const startTime = Date.now();
        const result = await model.generateContent(requestContent);
        const duration = ((Date.now() - startTime) / 1000).toFixed(1);
        const response = await result.response;
        const finishReason = response?.candidates?.[0]?.finishReason || 'STOP';
        const rawText = response.text().trim();
        const domains = parseDomainsFromAIResponse(rawText);
        const truncated = finishReason === 'MAX_TOKENS';

        lastWorkingModel = { apiKeyPrefix: keyPrefix, model: name };

        console.log(
          `Resposta IA recebida do modelo ${name} em ${duration}s (${domains.length} domínios brutos, finishReason: ${finishReason}).`
        );
        return { domains, model: name, truncated, finishReason };
      } catch (err) {
        const info = classifyGeminiError(err);
        lastClassifiedError = info;
        console.warn(`Modelo ${name} falhou: ${info.rawMessage}`);

        if (info.fatal) {
          throw new Error(info.userMessage);
        }

        if (info.notFound) {
          unavailableModels.add(`${keyPrefix}:${name}`);
          break;
        }

        if (info.retryable && attempt < maxAttempts) {
          const delayMs = 1500 * attempt;
          console.log(`Erro temporário em ${name}, aguardando ${delayMs}ms antes de tentar novamente...`);
          await sleep(delayMs);
          continue;
        }

        break;
      }
    }
  }

  console.error('ERRO CRÍTICO: Nenhum modelo Gemini respondeu com sucesso.');
  throw new Error(
    lastClassifiedError?.userMessage ||
      'Nenhum modelo do Gemini respondeu com sucesso. Verifique os logs do servidor.'
  );
}

async function uploadPdfToGeminiFilesApi(apiKey, pdfBuffer) {
  const uploadRes = await fetch(
    `https://generativelanguage.googleapis.com/upload/v1beta/files?uploadType=media&key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/pdf',
        'X-Goog-Upload-Protocol': 'raw',
      },
      body: pdfBuffer,
    }
  );

  if (!uploadRes.ok) {
    const errText = await uploadRes.text().catch(() => '');
    throw new Error(`Falha ao enviar PDF grande para a Files API do Gemini (${uploadRes.status}): ${errText}`);
  }

  const uploadJson = await uploadRes.json();
  let fileInfo = uploadJson.file || uploadJson;
  if (!fileInfo || !fileInfo.uri || !fileInfo.name) {
    throw new Error('Resposta inválida da Files API do Gemini ao enviar PDF.');
  }

  for (let i = 0; i < 15 && fileInfo.state === 'PROCESSING'; i++) {
    await sleep(2000);
    const checkRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/${fileInfo.name}?key=${encodeURIComponent(apiKey)}`
    );
    if (checkRes.ok) {
      const checkJson = await checkRes.json();
      fileInfo = checkJson.file || checkJson;
    }
  }

  if (fileInfo.state === 'FAILED') {
    throw new Error('O Gemini falhou ao processar o arquivo PDF enviado.');
  }

  return fileInfo;
}

async function deleteGeminiUploadedFile(apiKey, fileName) {
  if (!fileName) return;
  try {
    await fetch(
      `https://generativelanguage.googleapis.com/v1beta/${fileName}?key=${encodeURIComponent(apiKey)}`,
      { method: 'DELETE' }
    );
  } catch (err) {
    console.warn('Não foi possível remover arquivo temporário no Gemini:', err.message);
  }
}

/**
 * Serviço de Extração de Domínios via IA (Google Gemini)
 * Suporta divisão automática em blocos (tanto para PDFs extensos quanto para textos/planilhas grandes)
 * para evitar truncamento por MAX_TOKENS.
 *
 * @param {string} text Texto extraído do documento
 * @param {object} [options]
 * @param {Buffer} [options.pdfBuffer] Buffer do PDF para leitura visual/multimodal (PDFs escaneados/imagem)
 * @returns {Promise<{ domains: string[], model: string, mode: string, truncated?: boolean, chunksProcessed?: number }>}
 */
async function extractDomainsWithAI(text, options = {}) {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    throw new Error('Chave de API do Gemini não configurada no arquivo .env.');
  }

  console.log('Iniciando extração com IA (Gemini)...');

  const genAI = new GoogleGenerativeAI(apiKey);
  const safetySettings = [
    { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' },
    { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_NONE' },
    { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_NONE' },
    { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_NONE' },
  ];

  const meaningfulText = stripPdfPageMarkers(text);
  const hasPdfBuffer = Buffer.isBuffer(options.pdfBuffer) && options.pdfBuffer.length > 0;
  const canSplitPdf = hasPdfBuffer && Boolean(pdfLibModule);
  const canUseInlinePdf = hasPdfBuffer && options.pdfBuffer.length <= MAX_INLINE_PDF_BYTES;
  const canUseFileApiPdf =
    hasPdfBuffer &&
    options.pdfBuffer.length > MAX_INLINE_PDF_BYTES &&
    options.pdfBuffer.length <= MAX_FILE_API_PDF_BYTES;
  const canUseMultimodalPdf = canSplitPdf || canUseInlinePdf || canUseFileApiPdf;

  if (meaningfulText.length === 0 && !canUseMultimodalPdf) {
    if (hasPdfBuffer && options.pdfBuffer.length > MAX_FILE_API_PDF_BYTES) {
      throw new Error(
        `PDF baseado em imagem excede o limite de ${(MAX_FILE_API_PDF_BYTES / (1024 * 1024)).toFixed(0)}MB sem pdf-lib instalado. Execute "npm install" no servidor.`
      );
    }
    return { domains: [], model: 'none', mode: 'empty', chunksProcessed: 0 };
  }

  const keyPrefix = apiKey.slice(0, 12);
  const envModel = (process.env.GEMINI_MODEL || '').trim();
  const discovered = await discoverAvailableModels(apiKey);
  const stickyModel =
    lastWorkingModel.apiKeyPrefix === keyPrefix ? lastWorkingModel.model : null;

  const modelNames = Array.from(
    new Set([
      ...(envModel ? [envModel] : []),
      ...(stickyModel ? [stickyModel] : []),
      ...discovered.slice(0, 10),
      ...DEFAULT_MODEL_CANDIDATES,
    ])
  ).filter((name) => !unavailableModels.has(`${keyPrefix}:${name}`));

  const baseInstructions = `
Você é um assistente especializado em segurança cibernética e análise de documentos jurídicos/ofícios de bloqueio e desbloqueio DNS.

Sua tarefa:
1. Identificar TODOS os domínios de internet destinados ao BLOQUEIO ou DESBLOQUEIO presentes em TODAS as páginas do documento, sem omitir, resumir ou pular nenhuma linha.
2. Ignorar domínios institucionais, de sistemas judiciais ou de e-mails de autoridades (ex: google.com, pje.jus.br, anatel.gov.br, policiacivil.pe.gov.br, gov.br, jus.br, adobe.com, etc.).
3. Corrigir quebras de linha acidentais no meio de um domínio (ex: "site.\\ncom" -> "site.com").
4. Remover protocolos (http://, https://), caminhos (/pagina) e portas (:8080), retornando apenas o domínio/host limpo (ex: exemplo.com).
5. Ignorar textos explicativos, datas, nomes de empresas, e-mails, números de sequência ou termos jurídicos que não sejam domínios alvo.
6. Retornar APENAS a lista completa de domínios, um por linha, sem numeração, sem marcadores, sem blocos de código e sem explicações.
`.trim();

  const callSinglePdfBuffer = async (buf, label) => {
    const sizeMb = (buf.length / (1024 * 1024)).toFixed(2);
    if (buf.length <= MAX_INLINE_PDF_BYTES) {
      const requestContent = [
        baseInstructions,
        {
          inlineData: {
            mimeType: 'application/pdf',
            data: buf.toString('base64'),
          },
        },
      ];
      return runGeminiCall({
        genAI,
        keyPrefix,
        modelNames,
        safetySettings,
        requestContent,
        modeLabel: `${label} ${sizeMb}MB`,
      });
    }

    if (buf.length > MAX_FILE_API_PDF_BYTES) {
      throw new Error(
        `Bloco do PDF (${sizeMb} MB) excede o limite de ${(MAX_FILE_API_PDF_BYTES / (1024 * 1024)).toFixed(0)} MB da API do Gemini.`
      );
    }

    console.log(`Enviando PDF grande (${sizeMb} MB) para a Files API do Gemini...`);
    const uploaded = await uploadPdfToGeminiFilesApi(apiKey, buf);
    try {
      const requestContent = [
        baseInstructions,
        {
          fileData: {
            mimeType: 'application/pdf',
            fileUri: uploaded.uri,
          },
        },
      ];
      return await runGeminiCall({
        genAI,
        keyPrefix,
        modelNames,
        safetySettings,
        requestContent,
        modeLabel: `${label} FilesAPI ${sizeMb}MB`,
      });
    } finally {
      await deleteGeminiUploadedFile(apiKey, uploaded.name);
    }
  };

  /**
   * Processa um intervalo de páginas [startZero, endExcl) de um PDF carregado com pdf-lib.
   * Se o bloco ainda atingir MAX_TOKENS e tiver mais de 1 página, divide ao meio automaticamente.
   */
  const extractPdfPageRange = async (srcDoc, startZero, endExcl, totalPages, labelPrefix) => {
    const pageCount = endExcl - startZero;
    const chunkBuf =
      startZero === 0 && endExcl === totalPages
        ? options.pdfBuffer
        : await buildPdfSubsetBuffer(srcDoc, startZero, endExcl);

    const rangeLabel = `${labelPrefix} págs. ${startZero + 1}-${endExcl}/${totalPages}`;
    const res = await callSinglePdfBuffer(chunkBuf, rangeLabel);

    if (res.truncated && pageCount > 1) {
      const mid = startZero + Math.floor(pageCount / 2);
      console.warn(
        `Bloco ${rangeLabel} atingiu MAX_TOKENS; subdividindo em págs. ${startZero + 1}-${mid} e ${mid + 1}-${endExcl}...`
      );
      const left = await extractPdfPageRange(srcDoc, startZero, mid, totalPages, labelPrefix);
      const right = await extractPdfPageRange(srcDoc, mid, endExcl, totalPages, labelPrefix);
      return {
        domains: Array.from(new Set([...left.domains, ...right.domains])),
        model: right.model || left.model,
        truncated: Boolean(left.truncated || right.truncated),
        chunksProcessed: (left.chunksProcessed || 1) + (right.chunksProcessed || 1),
      };
    }

    return {
      domains: res.domains,
      model: res.model,
      truncated: Boolean(res.truncated),
      chunksProcessed: 1,
    };
  };

  const runMultimodalPdfExtraction = async (labelPrefix) => {
    if (pdfLibModule) {
      try {
        const { PDFDocument } = pdfLibModule;
        const srcDoc = await PDFDocument.load(options.pdfBuffer, { ignoreEncryption: true });
        const totalPages = srcDoc.getPageCount();

        if (totalPages > DEFAULT_PDF_PAGES_PER_CHUNK || options.pdfBuffer.length > MAX_INLINE_PDF_BYTES) {
          const ranges = [];
          for (let start = 0; start < totalPages; start += DEFAULT_PDF_PAGES_PER_CHUNK) {
            ranges.push({
              start,
              end: Math.min(start + DEFAULT_PDF_PAGES_PER_CHUNK, totalPages),
            });
          }

          console.log(
            `PDF multimodal com ${totalPages} página(s) dividido em ${ranges.length} bloco(s) de até ${DEFAULT_PDF_PAGES_PER_CHUNK} páginas (concorrência: ${DEFAULT_CHUNK_CONCURRENCY})...`
          );

          const overallStart = Date.now();
          const chunkResults = await mapWithConcurrency(
            ranges,
            DEFAULT_CHUNK_CONCURRENCY,
            (range) => extractPdfPageRange(srcDoc, range.start, range.end, totalPages, labelPrefix)
          );

          const merged = new Set();
          let anyTruncated = false;
          let totalChunksProcessed = 0;
          let usedModel = null;

          for (const cr of chunkResults) {
            for (const d of cr.domains || []) merged.add(d);
            if (cr.truncated) anyTruncated = true;
            totalChunksProcessed += cr.chunksProcessed || 1;
            if (cr.model) usedModel = cr.model;
          }

          const totalDuration = ((Date.now() - overallStart) / 1000).toFixed(1);
          console.log(
            `Extração visual em blocos concluída em ${totalDuration}s: ${merged.size} domínios únicos (${totalChunksProcessed} bloco(s), truncado: ${anyTruncated}).`
          );

          return {
            domains: Array.from(merged),
            model: usedModel || 'gemini',
            truncated: anyTruncated,
            chunksProcessed: totalChunksProcessed,
          };
        }

        // PDF pequeno (<= 5 páginas e <= 19MB): tenta direto, mas subdivide se atingir MAX_TOKENS
        return await extractPdfPageRange(srcDoc, 0, totalPages, totalPages, labelPrefix);
      } catch (splitErr) {
        console.warn(
          `Não foi possível subdividir PDF com pdf-lib (${splitErr.message}); tentando envio único...`
        );
      }
    } else {
      console.warn(
        'Módulo pdf-lib não encontrado. Execute "npm install" no servidor para habilitar divisão automática de PDFs extensos.'
      );
    }

    const singleRes = await callSinglePdfBuffer(options.pdfBuffer, labelPrefix);
    return { ...singleRes, chunksProcessed: 1 };
  };

  /**
   * Processa um bloco de texto; se atingir MAX_TOKENS e tiver mais de 1 linha, subdivide ao meio.
   */
  const extractTextChunk = async (chunkText, label) => {
    const res = await runGeminiCall({
      genAI,
      keyPrefix,
      modelNames,
      safetySettings,
      requestContent: `${baseInstructions}\n\nCONTEÚDO DO DOCUMENTO:\n---\n${chunkText}\n---`,
      modeLabel: `${label} (${chunkText.length} chars)`,
    });

    if (res.truncated) {
      const lines = chunkText.split('\n');
      if (lines.length > 1) {
        const mid = Math.floor(lines.length / 2);
        const leftText = lines.slice(0, mid).join('\n');
        const rightText = lines.slice(mid).join('\n');
        console.warn(`Bloco de texto "${label}" atingiu MAX_TOKENS; subdividindo em 2 partes...`);
        const left = await extractTextChunk(leftText, `${label}.1`);
        const right = await extractTextChunk(rightText, `${label}.2`);
        return {
          domains: Array.from(new Set([...left.domains, ...right.domains])),
          model: right.model || left.model,
          truncated: Boolean(left.truncated || right.truncated),
          chunksProcessed: (left.chunksProcessed || 1) + (right.chunksProcessed || 1),
        };
      }
    }

    return {
      domains: res.domains,
      model: res.model,
      truncated: Boolean(res.truncated),
      chunksProcessed: 1,
    };
  };

  // Se não há texto real (ex.: PDF composto por imagens/escaneado, onde pdf-parse retorna apenas "-- 1 of N --"),
  // envia o PDF diretamente para leitura multimodal em blocos pelo Gemini.
  if (meaningfulText.length < 50 && canUseMultimodalPdf) {
    const sizeMb = (options.pdfBuffer.length / (1024 * 1024)).toFixed(2);
    console.log(
      `PDF sem camada de texto útil (${meaningfulText.length} chars após limpar marcadores). Usando leitura visual/multimodal (${sizeMb} MB)...`
    );
    const pdfRes = await runMultimodalPdfExtraction('PDF multimodal');
    return { ...pdfRes, mode: 'pdf-multimodal' };
  }

  // Modo texto (com divisão automática em blocos se o conteúdo for grande)
  const safeText =
    meaningfulText.length > 2000000
      ? meaningfulText.substring(0, 2000000)
      : meaningfulText;
  const textChunks = splitTextIntoChunks(safeText, DEFAULT_TEXT_CHUNK_CHARS);

  let textRes;
  if (textChunks.length === 1) {
    textRes = await extractTextChunk(textChunks[0], 'texto');
  } else {
    console.log(
      `Documento de texto extenso (${safeText.length} chars) dividido em ${textChunks.length} bloco(s) (concorrência: ${DEFAULT_CHUNK_CONCURRENCY})...`
    );
    const overallStart = Date.now();
    const chunkResults = await mapWithConcurrency(
      textChunks,
      DEFAULT_CHUNK_CONCURRENCY,
      (chunk, idx) => extractTextChunk(chunk, `texto ${idx + 1}/${textChunks.length}`)
    );

    const merged = new Set();
    let anyTruncated = false;
    let totalChunksProcessed = 0;
    let usedModel = null;

    for (const cr of chunkResults) {
      for (const d of cr.domains || []) merged.add(d);
      if (cr.truncated) anyTruncated = true;
      totalChunksProcessed += cr.chunksProcessed || 1;
      if (cr.model) usedModel = cr.model;
    }

    const totalDuration = ((Date.now() - overallStart) / 1000).toFixed(1);
    console.log(
      `Extração de texto em blocos concluída em ${totalDuration}s: ${merged.size} domínios únicos (${totalChunksProcessed} bloco(s), truncado: ${anyTruncated}).`
    );

    textRes = {
      domains: Array.from(merged),
      model: usedModel || 'gemini',
      truncated: anyTruncated,
      chunksProcessed: totalChunksProcessed,
    };
  }

  // Fallback para PDFs híbridos (ex.: capa/rodapé com texto selecionável + tabela escaneada como imagem)
  if (textRes.domains.length === 0 && canUseMultimodalPdf) {
    const sizeMb = (options.pdfBuffer.length / (1024 * 1024)).toFixed(2);
    console.log(
      `Extração por texto retornou 0 domínios. Tentando leitura visual/multimodal do PDF (${sizeMb} MB)...`
    );
    const pdfRes = await runMultimodalPdfExtraction('PDF multimodal fallback');
    return { ...pdfRes, mode: 'pdf-multimodal' };
  }

  return { ...textRes, mode: 'text' };
}

module.exports = {
  extractDomainsWithAI,
  discoverAvailableModels,
  parseDomainsFromAIResponse,
  stripPdfPageMarkers,
  splitTextIntoChunks,
};
