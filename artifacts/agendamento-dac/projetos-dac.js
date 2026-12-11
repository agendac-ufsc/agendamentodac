// Projetos de extensão do DAC oferecidos no formulário de inscrição.
// O admin pode ativar/desativar cada projeto e adicionar novos (com link
// opcional) em Configurações → Formulários; a lista fica no Redis e o
// formulário mostra só os projetos ativos.

const PROJETOS_DAC_PADRAO = [
    { nome: 'Em Cena - Carmen Fossari', link: 'https://dac.ufsc.br/projeto_em_cena/', ativo: true },
    { nome: 'Projeto 12:30', link: 'https://dac.ufsc.br/projeto-1230/', ativo: true },
    { nome: 'Projeto Igrejinha Musical', link: 'https://dac.ufsc.br/projeto-igrejinha-musical/', ativo: true }
];

const MAX_PROJETOS_DAC = 20;
const MAX_NOME_PROJETO_DAC = 80;
const MAX_LINK_PROJETO_DAC = 300;

function normalizarLinkProjetoDac(link) {
    const texto = String(link || '').trim().slice(0, MAX_LINK_PROJETO_DAC);
    if (!texto) return '';
    try {
        const url = new URL(texto);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
        return url.toString();
    } catch {
        return '';
    }
}

// Retorna a lista normalizada ou null quando o valor não é uma lista.
// Projeto sem nome é descartado; nome repetido (sem diferenciar maiúsculas)
// fica só com a primeira ocorrência.
function normalizarProjetosDac(valor) {
    if (!Array.isArray(valor)) return null;
    const vistos = new Set();
    const projetos = [];
    for (const item of valor) {
        if (!item || typeof item !== 'object') continue;
        const nome = String(item.nome || '').trim().slice(0, MAX_NOME_PROJETO_DAC);
        if (!nome) continue;
        const chave = nome.toLowerCase();
        if (vistos.has(chave)) continue;
        vistos.add(chave);
        projetos.push({
            nome,
            link: normalizarLinkProjetoDac(item.link),
            ativo: item.ativo !== false
        });
        if (projetos.length >= MAX_PROJETOS_DAC) break;
    }
    return projetos;
}

module.exports = {
    PROJETOS_DAC_PADRAO,
    MAX_PROJETOS_DAC,
    normalizarProjetosDac
};
