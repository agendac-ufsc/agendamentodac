const DEFAULT_MANUAL_EVALUATIONS = 3;
const MAX_MANUAL_EVALUATIONS = 20;

function normalizeEvaluationMode(mode) {
    return mode === 'manual' ? 'manual' : 'automatico';
}

function normalizeManualEvaluationCount(value) {
    const parsed = Number.parseInt(value, 10);
    return Number.isFinite(parsed) && parsed > 0
        ? Math.min(parsed, MAX_MANUAL_EVALUATIONS)
        : DEFAULT_MANUAL_EVALUATIONS;
}

function resolveRequiredEvaluationCount({ mode, manualCount, evaluatorCount }) {
    if (normalizeEvaluationMode(mode) === 'manual') {
        return normalizeManualEvaluationCount(manualCount);
    }
    if (evaluatorCount === null || evaluatorCount === undefined) {
        return normalizeManualEvaluationCount(manualCount);
    }
    const parsed = Number(evaluatorCount);
    if (!Number.isFinite(parsed) || parsed < 0) {
        return normalizeManualEvaluationCount(manualCount);
    }
    return Math.max(1, Math.floor(parsed));
}

// Avaliadores marcados como somente leitura acompanham o painel, mas não
// avaliam: não entram na contagem do modo automático nem podem registrar
// avaliações. O campo é opcional — registros antigos sem ele contam normal.
function contarAvaliadoresComDireitoAVoto(avaliadores) {
    if (!Array.isArray(avaliadores)) return 0;
    return avaliadores.filter(avaliador => avaliador?.somenteLeitura !== true).length;
}

// Só as N primeiras avaliações finalizadas contam para o resultado — pela
// data de finalização. As demais ficam registradas e visíveis, mas não entram
// na média nem na desclassificação. Sem um total válido, contam todas.
function obterAvaliacoesContadas(avaliacoes, totalNecessario) {
    const total = Number(totalNecessario);
    const finalizadas = (Array.isArray(avaliacoes) ? avaliacoes : [])
        .filter(avaliacao => avaliacao?.finalized === true);
    const ordenadas = [...finalizadas].sort((a, b) => {
        const ta = Date.parse(a.finalizedAt || a.updatedAt || '') || 0;
        const tb = Date.parse(b.finalizedAt || b.updatedAt || '') || 0;
        return ta - tb;
    });
    return Number.isFinite(total) && total > 0 ? ordenadas.slice(0, total) : ordenadas;
}

module.exports = {
    normalizeEvaluationMode,
    normalizeManualEvaluationCount,
    resolveRequiredEvaluationCount,
    contarAvaliadoresComDireitoAVoto,
    obterAvaliacoesContadas
};
