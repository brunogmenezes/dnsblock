const { GoogleGenerativeAI } = require('@google/generative-ai');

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
 * Remove marcadores de página inseridos pelo pdf-parse v2 (ex.: "-- 1 of 29 --")
 * e caracteres de controle para medir se o PDF realmente tem camada de texto.
 */
function stripPdfPageMarkers(text) {
  return String(text || '')
    .replace(/\f/g, '\n')
    .replace(/^\s*--\s*\d+\s+of\s+\d+\s*--\s*$/gim, '')
    .trim();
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

  // Aguarda processamento caso o arquivo ainda não esteja ACTIVE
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
 * @param {string} text Texto extraído do documento
 * @param {object} [options]
 * @param {Buffer} [options.pdfBuffer] Buffer do PDF para leitura visual/multimodal (PDFs escaneados/imagem)
 * @returns {Promise<{ domains: string[], model: string, mode: string, truncated?: boolean }>}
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
  const canUseInlinePdf = hasPdfBuffer && options.pdfBuffer.length <= MAX_INLINE_PDF_BYTES;
  const canUseFileApiPdf =
    hasPdfBuffer &&
    options.pdfBuffer.length > MAX_INLINE_PDF_BYTES &&
    options.pdfBuffer.length <= MAX_FILE_API_PDF_BYTES;
  const canUseMultimodalPdf = canUseInlinePdf || canUseFileApiPdf;

  const pdfTooLarge = hasPdfBuffer && options.pdfBuffer.length > MAX_FILE_API_PDF_BYTES;

  if (meaningfulText.length === 0 && !canUseMultimodalPdf) {
    if (pdfTooLarge) {
      throw new Error(
        `PDF baseado em imagem excede o limite de ${(MAX_FILE_API_PDF_BYTES / (1024 * 1024)).toFixed(0)}MB para leitura visual via IA.`
      );
    }
    return { domains: [], model: 'none', mode: 'empty' };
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

  const runMultimodalPdfExtraction = async (labelPrefix) => {
    const sizeMb = (options.pdfBuffer.length / (1024 * 1024)).toFixed(2);
    if (canUseInlinePdf) {
      const requestContent = [
        baseInstructions,
        {
          inlineData: {
            mimeType: 'application/pdf',
            data: options.pdfBuffer.toString('base64'),
          },
        },
      ];
      return runGeminiCall({
        genAI,
        keyPrefix,
        modelNames,
        safetySettings,
        requestContent,
        modeLabel: `${labelPrefix} ${sizeMb}MB`,
      });
    }

    // PDF entre 19MB e 50MB: envia via Gemini Files API e remove ao concluir
    console.log(`Enviando PDF grande (${sizeMb} MB) para a Files API do Gemini...`);
    const uploaded = await uploadPdfToGeminiFilesApi(apiKey, options.pdfBuffer);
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
        modeLabel: `${labelPrefix} FilesAPI ${sizeMb}MB`,
      });
    } finally {
      await deleteGeminiUploadedFile(apiKey, uploaded.name);
    }
  };

  // Se não há texto real (ex.: PDF composto por imagens/escaneado, onde pdf-parse retorna apenas "-- 1 of N --"),
  // envia o PDF diretamente para leitura multimodal pelo Gemini.
  if (meaningfulText.length < 50 && canUseMultimodalPdf) {
    const sizeMb = (options.pdfBuffer.length / (1024 * 1024)).toFixed(2);
    console.log(
      `PDF sem camada de texto útil (${meaningfulText.length} chars após limpar marcadores). Usando leitura visual/multimodal (${sizeMb} MB)...`
    );
    const pdfRes = await runMultimodalPdfExtraction('PDF multimodal');
    return { ...pdfRes, mode: 'pdf-multimodal' };
  }

  // Modo texto normal
  const truncatedText =
    meaningfulText.length > 1000000
      ? meaningfulText.substring(0, 1000000) + '\n... [TRUNCADO POR SEGURANÇA] ...'
      : meaningfulText;

  const textRes = await runGeminiCall({
    genAI,
    keyPrefix,
    modelNames,
    safetySettings,
    requestContent: `${baseInstructions}\n\nCONTEÚDO DO DOCUMENTO:\n---\n${truncatedText}\n---`,
    modeLabel: `${truncatedText.length} chars`,
  });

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
};
