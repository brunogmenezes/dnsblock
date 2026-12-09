require('dotenv').config();
const { extractDomainsWithAI } = require('../src/services/aiExtractor');

async function testExtraction() {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    console.error('GEMINI_API_KEY não encontrada no .env');
    process.exit(1);
  }

  try {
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
