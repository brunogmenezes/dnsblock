require('dotenv').config();
const fs = require('fs');
const { PDFParse } = require('pdf-parse');
const { extractDomainsWithAI } = require('../src/services/aiExtractor');

async function testExtraction() {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    console.error('GEMINI_API_KEY não encontrada no .env');
    process.exit(1);
  }

  try {
    const pdfArg = process.argv[2];
    if (pdfArg) {
      const pdfBuffer = fs.readFileSync(pdfArg);
      const parser = new PDFParse({ data: pdfBuffer });
      const data = await parser.getText();
      await parser.destroy();

      console.log(`Arquivo: ${pdfArg} (${(pdfBuffer.length / (1024 * 1024)).toFixed(2)} MB)`);
      console.log(`Texto bruto pdf-parse: ${(data.text || '').length} chars`);

      const result = await extractDomainsWithAI(data.text, { pdfBuffer });
      console.log(`Sucesso! Modelo: ${result.model} | Modo: ${result.mode} | Truncado: ${Boolean(result.truncated)}`);
      console.log(`Total de domínios extraídos: ${result.domains.length}`);
      console.log('Primeiros 10:', result.domains.slice(0, 10));
      console.log('Últimos 10:', result.domains.slice(-10));
      return;
    }

    const sampleText = `
      OFÍCIO TESTE
      Determino o bloqueio dos seguintes domínios:
      https://exemplo1.bet/login
      site-teste2.com.br
      sub.exemplo3.online
      Contato: suporte@anatel.gov.br
    `;
    const result = await extractDomainsWithAI(sampleText);
    console.log('Sucesso! Modelo utilizado:', result.model);
    console.log('Domínios extraídos:', result.domains);
  } catch (err) {
    console.error('Erro no teste com Gemini:', err.message);
    process.exit(1);
  }
}

testExtraction();
