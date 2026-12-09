require('dotenv').config();
const { discoverAvailableModels } = require('../src/services/aiExtractor');

async function listModels() {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    console.error('ERRO: GEMINI_API_KEY não encontrada no .env');
    process.exit(1);
  }

  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`
  );
  if (!res.ok) {
    const body = await res.text();
    console.error(`Falha ao consultar ListModels (${res.status}):`, body);
    process.exit(1);
  }

  const models = await discoverAvailableModels(apiKey);
  console.log('Modelos compatíveis com generateContent (em ordem de prioridade):');
  models.forEach((m, i) => console.log(`${i + 1}. ${m}`));
}

listModels().catch((err) => {
  console.error('Erro inesperado:', err.message);
  process.exit(1);
});
