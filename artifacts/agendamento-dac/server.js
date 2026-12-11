require('dotenv').config();

// Captura qualquer crash antes de chegar nos handlers — crítico para serverless
process.on('uncaughtException', (err) => {
    console.error('❌ [process] uncaughtException:', err.message, err.stack);
});
process.on('unhandledRejection', (reason) => {
    console.error('❌ [process] unhandledRejection:', reason);
});

const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const axios = require('axios');
const { google } = require('googleapis');
const { Redis } = require('@upstash/redis');
const multer = require('multer');
const AdmZip = require('adm-zip');
const { put: putBlob, get: getBlob, head: headBlob, del: deleteBlob } = require('@vercel/blob');
const { handleUpload } = require('@vercel/blob/client');
const { createHmac, randomUUID, randomInt, timingSafeEqual } = require('crypto');
const { Readable } = require('stream');
const { createAssessmentStore } = require('./assessment-store');
const {
    encontrarCriterioEliminatorioReprovado,
    encontrarDesclassificacaoProposta,
    podeCorrigirDesclassificacao
} = require('./evaluation-disqualification');
const {
    EVALUATOR_SESSION_TTL_SECONDS,
    authenticateEvaluatorSession,
    canDeleteInscricoes,
    createEvaluatorSession,
    isReadOnlyEvaluator,
    normalizeEvaluatorEmail,
    revokeEvaluatorSession
} = require('./evaluator-auth');
const { ADMIN_SESSION_TTL_SECONDS, createAdminSessionToken, verifyAdminSessionToken } = require('./admin-session');
const {
    ACESSO_RAPIDO_TOKEN_KEY,
    gerarTokenAcessoRapido,
    hashTokenAcessoRapido,
    extrairTokenBearer,
    verificarBearerAcessoRapido
} = require('./acesso-rapido');
const {
    normalizarTextoCalendario: normalizarTituloArquivo,
    extrairNomeEventoCalendario,
    isTrustedLegacyCalendarEvent,
    avaliarElegibilidadeArquivo,
    etapasEsperadasArquivo,
    chaveEtapaEsperada,
    chaveEventoCalendario,
    criarRegistroArquivado,
    criarResumoBloqueioArquivo,
    filtrarRegistrosArquivadosExcluidos,
    obterBlobUrlUploadInscricao,
    filtrarUploadsBlobExcluidos,
    correspondeEventoEtapa
} = require('./registration-archive');
const { parseRedisValue } = require('./redis-value');
const { generateActivityReportPdf } = require('./activity-report-pdf');
const {
    normalizeEvaluationMode,
    normalizeManualEvaluationCount,
    resolveRequiredEvaluationCount,
    contarAvaliadoresComDireitoAVoto,
    obterAvaliacoesContadas
} = require('./evaluation-threshold');
const {
    MINIMUM_REST_INTERVAL_MINUTES,
    schedulesConflict,
    scheduleConflictsWithCalendarEvents,
    shouldBlockScheduleConflict,
    horariosHomologados,
    usesMinimumRestInterval,
    classifyCalendarEventSource,
    createOfficializedCalendarBlocks
} = require('./schedule-time-conflicts');
const { validateScheduleRules } = require('./schedule-rules');
const { PROJETOS_DAC_PADRAO, normalizarProjetosDac } = require('./projetos-dac');
const {
    createCalendarContactNoteService
} = require('./calendar-contact-note');
const {
    MAX_MATERIAL_FILES,
    MAX_MATERIAL_FILE_BYTES,
    MAX_MATERIAL_TOTAL_BYTES,
    normalizarIdInscricao,
    criarTokenMateriaisDivulgacao,
    validarTokenMateriaisDivulgacao,
    normalizarMimeType,
    obterMimeTypeMaterial,
    normalizarNomeMaterial,
    pathnameMaterialDivulgacaoValido,
    validarAssinaturaMaterial,
    validarListaMateriais
} = require('./divulgacao-materiais');

const app = express();
app.use(cors());
// O termo assinado é enviado como PDF em base64; manter margem suficiente para o anexo.
app.use(express.json({ limit: '10mb' }));
app.use('/api', (_req, res, next) => { res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate'); next(); });
app.use(express.static(path.join(__dirname, 'dist/public'), { index: false }));
app.use(express.static(path.join(__dirname), { index: false }));

// O token precisa ser o Read-Write Token criado na loja do Vercel Blob.
// Remover aspas externas evita que um valor copiado como "token" seja recusado.
const blobReadWriteToken = String(process.env.BLOB_READ_WRITE_TOKEN || '')
    .trim()
    .replace(/^(['"])(.*)\1$/s, '$2')
    .trim();
const blobStorageReady = Boolean(blobReadWriteToken);
if (!blobStorageReady) {
    console.warn('⚠️ [Vercel Blob] BLOB_READ_WRITE_TOKEN não configurado; uploads ficarão indisponíveis.');
} else {
    console.log('✅ [Vercel Blob] Read-Write Token detectado.');
    if (!blobReadWriteToken.startsWith('vercel_blob_rw_')) {
        console.warn('⚠️ [Vercel Blob] O valor não começa com vercel_blob_rw_; confirme que é o Read-Write Token da loja, não um token de cliente ou uma URL.');
    }
}
const blobOptions = options => ({ ...options, token: blobReadWriteToken });
// Os documentos da inscrição podem estar em qualquer formato; estes limites
// controlam somente a quantidade e o tamanho dos arquivos por campo.
const regrasDocumentosTeste = {
    testeCurriculoPessoaFisica: { max: 1, bytes: 50 * 1024 * 1024 },
    testeDocumentoPessoaFisica: { max: 5, bytes: 50 * 1024 * 1024 },
    testePortfolioPessoaJuridica: { max: 1, bytes: 100 * 1024 * 1024 },
    testeContratoPessoaJuridica: { max: 1, bytes: 50 * 1024 * 1024 },
    testeDocumentoRepresentantePessoaJuridica: { max: 1, bytes: 50 * 1024 * 1024 },
    testeDocumentoCnpjPessoaJuridica: { max: 1, bytes: 50 * 1024 * 1024 },
    testeComprovanteVinculoUfsc: { max: 1, bytes: 50 * 1024 * 1024 },
    testeFichaTecnicaProposta: { max: 1, bytes: 50 * 1024 * 1024 },
    testeLinksVideoProposta: { max: 5, bytes: 50 * 1024 * 1024 },
    testeOutrosLinksProposta: { max: 1, bytes: 50 * 1024 * 1024 }
};
const nomeArquivoSeguro = value => String(value || 'arquivo')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .slice(-150) || 'arquivo';
function criarComprovanteUploadInscricao(id) {
    if (!blobStorageReady || !id) return '';
    return createHmac('sha256', blobReadWriteToken)
        .update(`dac-inscricao-document-upload:${String(id)}`)
        .digest('hex');
}
function validarComprovanteUploadInscricao(id, comprovante) {
    if (!blobStorageReady || !id || !/^[a-f0-9]{64}$/i.test(String(comprovante || ''))) return false;
    const esperado = Buffer.from(criarComprovanteUploadInscricao(id), 'hex');
    const recebido = Buffer.from(String(comprovante), 'hex');
    return esperado.length === recebido.length && timingSafeEqual(esperado, recebido);
}
function pathnameDocumentoDaInscricaoValido(pathname, id) {
    const partes = String(pathname || '').split('/');
    return partes.length === 3
        && partes[0] === 'inscricoes'
        && partes[1] === String(id)
        && Boolean(partes[2])
        && partes[2] !== '.'
        && partes[2] !== '..';
}
const uploadDocumentosTeste = multer({
    storage: multer.memoryStorage(),
    limits: { files: 30, fileSize: 100 * 1024 * 1024 }
});
const uploadRegistrosAtividades = multer({
    storage: multer.memoryStorage(),
    limits: { files: 5, fileSize: 20 * 1024 * 1024 }
});

// Configurar Google Calendar — locais disponíveis
const CALENDAR_IDS = {
    teatro: 'oto.bezerra@ufsc.br',
    igrejinha: process.env.IGREJINHA_CALENDAR_ID || 'c_e19d30c40d4de176bc7d4e11ada96bfaffd130b3ed499d9807c88785e2c71c05@group.calendar.google.com'
};
const CALENDAR_ID = CALENDAR_IDS.teatro; // retrocompatibilidade
let googleAuthClient;
let SERVICE_ACCOUNT_EMAIL = '';

// Funções para persistência com Upstash Redis (REST)
const AGENDAMENTOS_KEY = 'agendamentos_v1';

let redis;
try {
    let url = (process.env.UPSTASH_REDIS_REST_URL || '').replace(/^["']|["']$/g, '');
    let token = (process.env.UPSTASH_REDIS_REST_TOKEN || '').replace(/^["']|["']$/g, '');

    // Fallback: aceitar REDIS_URL em vários formatos
    // - https://default:TOKEN@HOST.upstash.io  (REST)
    // - rediss://default:TOKEN@HOST.upstash.io:PORT  (Redis TLS — formato padrão do Vercel/Upstash integration)
    // - redis://default:TOKEN@HOST:PORT
    if ((!url || !token) && process.env.REDIS_URL) {
        const raw = process.env.REDIS_URL.replace(/^["']|["']$/g, '');
        console.log(`[Redis] Tentando REDIS_URL — protocolo detectado: ${raw.split(':')[0]}`);
        try {
            const parsed = new URL(raw);
            if (parsed.protocol === 'https:') {
                url = `${parsed.protocol}//${parsed.hostname}`;
                token = parsed.password || parsed.username;
            } else if (parsed.protocol === 'rediss:' || parsed.protocol === 'redis:') {
                // Upstash via integração Vercel: rediss://default:TOKEN@host.upstash.io:PORT
                // Converter para REST: https://host.upstash.io + token = password
                url = `https://${parsed.hostname}`;
                token = parsed.password || parsed.username;
                console.log(`[Redis] REDIS_URL rediss:// convertido para REST — host: ${parsed.hostname}`);
            }
        } catch (parseErr) {
            console.error('[Redis] Erro ao parsear REDIS_URL:', parseErr.message);
        }
    }

    // Corrige caso as credenciais tenham sido salvas invertidas
    if (url && token && !url.startsWith('https://') && token.startsWith('https://')) {
        [url, token] = [token, url];
    }
    if (url && token) {
        redis = new Redis({ url, token });
        console.log('✅ [Redis] Cliente Upstash REST inicializado com sucesso.');
    } else {
        console.warn('⚠️ [Redis] Credenciais Upstash não encontradas no ambiente.');
    }
} catch (e) {
    console.error('❌ [Redis] Erro ao inicializar cliente:', e.message);
}

const assessmentStore = redis ? createAssessmentStore(redis) : null;
const EVALUATOR_SESSION_COOKIE = 'dac_evaluator_session';
const ADMIN_SESSION_COOKIE = 'dac_admin_session';
const INSCRICOES_ARQUIVADAS_KEY = 'inscricoes_arquivadas_v1';
const EVALUATOR_CANCELLED_INSCRIPTIONS_KEY = 'avaliador_inscricoes_canceladas_v1';
const ARQUIVAMENTO_LOCK_KEY = 'inscricoes_arquivamento_lock';

function obterSenhaAdminConfigurada() {
    return String(process.env.ADMIN_PASSWORD || '')
        .replace(/^["']|["']$/g, '')
        .trim();
}

function getEvaluatorCookieOptions(req) {
    const forwardedProto = String(req.headers['x-forwarded-proto'] || '')
        .split(',')[0]
        .trim()
        .toLowerCase();
    return {
        httpOnly: true,
        secure: req.secure || forwardedProto === 'https',
        // Lax (e não Strict) e path '/' para a sessão sobreviver ao refresh e
        // à navegação entre os painéis (/avaliador <-> /admin) no mesmo site.
        // Com path '/api' e SameSite Strict o cookie nem sempre acompanhava
        // as requisições depois de recarregar a página no Vercel.
        sameSite: 'lax',
        path: '/'
    };
}

function getEvaluatorSessionCookie(req) {
    const cookies = String(req.headers.cookie || '').split(';');
    for (const cookie of cookies) {
        const separator = cookie.indexOf('=');
        if (separator < 0 || cookie.slice(0, separator).trim() !== EVALUATOR_SESSION_COOKIE) continue;
        try {
            return decodeURIComponent(cookie.slice(separator + 1).trim());
        } catch {
            return '';
        }
    }
    return '';
}

function getAdminSessionCookie(req) {
    const cookies = String(req.headers.cookie || '').split(';');
    for (const cookie of cookies) {
        const separator = cookie.indexOf('=');
        if (separator < 0 || cookie.slice(0, separator).trim() !== ADMIN_SESSION_COOKIE) continue;
        try {
            return decodeURIComponent(cookie.slice(separator + 1).trim());
        } catch {
            return '';
        }
    }
    return '';
}

function isSameOriginRequest(req) {
    const origin = String(req.headers.origin || '').trim();
    if (!origin) return true;
    try {
        const originHost = new URL(origin).host.toLowerCase();
        const requestHost = String(req.headers['x-forwarded-host'] || req.headers.host || '')
            .split(',')[0]
            .trim()
            .toLowerCase();
        return Boolean(requestHost) && originHost === requestHost;
    } catch {
        return false;
    }
}

function requireAdminSession(req, res, next) {
    const password = obterSenhaAdminConfigurada();
    if (!password) {
        return res.status(503).json({ error: 'A senha administrativa não está configurada no ambiente de produção.' });
    }
    if (!isSameOriginRequest(req)) {
        return res.status(403).json({ error: 'Origem da solicitação não autorizada.' });
    }
    if (!verifyAdminSessionToken(password, getAdminSessionCookie(req))) {
        return res.status(401).json({ error: 'Sessão administrativa inválida ou expirada. Entre novamente.' });
    }
    next();
}

// Acesso rápido (Muse): aceita a sessão do admin no navegador OU o token
// Bearer gerado no painel (aba Configurações → Regras). O token só vale
// para as rotas de leitura onde este middleware é usado — inscrições e
// arquivo — e nunca substitui a sessão nas rotas de escrita do admin.
// Um Bearer presente e inválido responde 401 direto, sem cair na sessão.
async function requireAdminSessionOuToken(req, res, next) {
    const bearer = extrairTokenBearer(req);
    if (bearer) {
        if (await verificarBearerAcessoRapido(redis, bearer)) return next();
        return res.status(401).json({ error: 'Token de acesso rápido inválido ou revogado. Gere um novo token no painel do admin.' });
    }
    return requireAdminSession(req, res, next);
}

async function findEvaluatorSession(req) {
    if (!redis) return { status: 'unavailable', evaluator: null };
    const token = getEvaluatorSessionCookie(req);
    if (!token) return { status: 'unauthenticated', evaluator: null };

    const evaluators = parseRedisValue(await redis.get('avaliadores')) || [];
    const session = await authenticateEvaluatorSession(redis, token, evaluators);
    return session.authenticated
        ? { status: 'authenticated', evaluator: session.evaluator, token }
        : { status: 'unauthenticated', evaluator: null };
}

const getAgendamentos = async () => {
    try {
        if (redis) {
            const data = await redis.get(AGENDAMENTOS_KEY);
            const parsed = parseRedisValue(data);
            return Array.isArray(parsed) ? parsed : [];
        }
    } catch (error) {
        console.error('❌ [Redis] Erro ao buscar agendamentos:', error.message);
    }
    return [];
};

const saveAgendamento = async (novoAgendamento) => {
    try {
        if (redis) {
            const agendamentos = await getAgendamentos();
            if (!novoAgendamento.id) {
                novoAgendamento.id = `site_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
            }
            agendamentos.push(novoAgendamento);
            // Upstash REST serializa automaticamente — não usar JSON.stringify extra
            await redis.set(AGENDAMENTOS_KEY, agendamentos);
            console.log("✅ [Redis] Agendamento salvo com sucesso. Dados:", JSON.stringify(novoAgendamento));
            return true;
        }
    } catch (error) {
        console.error('❌ [Redis] Erro ao salvar agendamento:', error.message);
    }
    return false;
};

const updateAgendamento = async (id, campos) => {
    try {
        if (redis) {
            const agendamentos = await getAgendamentos();
            const idNormalizado = String(id);
            const idx = agendamentos.findIndex(a => String(a.id) === idNormalizado);
            if (idx === -1) return false;
            agendamentos[idx] = { ...agendamentos[idx], ...campos };
            await redis.set(AGENDAMENTOS_KEY, agendamentos);
            return true;
        }
    } catch (error) {
        console.error('❌ [Redis] Erro ao atualizar agendamento:', error.message);
    }
    return false;
};

const verificarEventosNoCalendario = async (agendamento) => {
    if (!googleAuthClient) await initGoogleAuth();
    try {
        const allEvents = await calendar.events.list({
            auth: googleAuthClient,
            calendarId: CALENDAR_ID,
            maxResults: 2500,
            singleEvents: true
        });

        const nomesEtapas = { ensaio: 'Ensaio', montagem: 'Montagem', evento: 'Evento', desmontagem: 'Desmontagem' };
        const eventosEsperados = [];

        // Listar todos os eventos esperados para este agendamento
        for (const key in agendamento.etapas) {
            const itens = Array.isArray(agendamento.etapas[key]) ? agendamento.etapas[key] : [agendamento.etapas[key]];
            itens.forEach((item, i) => {
                const label = itens.length > 1 ? `${nomesEtapas[key]} ${i + 1}` : nomesEtapas[key];
                const eventSummary = `${label}: ${agendamento.evento}`;
                eventosEsperados.push(eventSummary);
            });
        }

        // Verificar se os eventos ainda existem no calendário
        // Usamos uma lógica mais flexível: se encontrarmos QUALQUER evento que mencione o e-mail do proponente
        // e tenha o nome do evento no título, consideramos que o agendamento ainda é válido.
        const eventosEncontrados = allEvents.data.items.filter(e => {
            const summaryMatch = e.summary && e.summary.toLowerCase().includes(agendamento.evento.toLowerCase());
            const descriptionMatch = e.description && e.description.toLowerCase().includes(agendamento.email.toLowerCase());
            return summaryMatch && descriptionMatch;
        });

        // Se nenhum evento foi encontrado, significa que foram apagados
        // Para agendamentos muito recentes (menos de 5 minutos), assumimos que existem (evita delay de propagação do Google)
        const isRecent = agendamento.id && (Date.now() - parseInt(agendamento.id)) < 300000;
        return eventosEncontrados.length > 0 || isRecent;
    } catch (error) {
        console.error('⚠️ [Google Calendar] Erro ao verificar eventos:', error.message);
        return true; // Assume que existem para não quebrar o fluxo
    }
};

const deleteAgendamentoById = async (id) => {
    try {
        if (!redis) return false;
        const agendamentos = await getAgendamentos();
        const agendamentoAExcluir = agendamentos.find(a => String(a.id) === String(id));
        if (!agendamentoAExcluir) return false;

        let eventosFalhos = 0;
        if (agendamentoAExcluir.etapas) {
            if (!googleAuthClient) await initGoogleAuth();
        }
        if (agendamentoAExcluir.etapas && googleAuthClient) {
            const calendarId = agendamentoAExcluir.calendarId
                || CALENDAR_IDS[(agendamentoAExcluir.local || 'teatro').toLowerCase()]
                || CALENDAR_IDS.teatro;
            const resposta = await calendar.events.list({
                auth: googleAuthClient,
                calendarId,
                maxResults: 2500,
                singleEvents: true
            });
            const eventos = resposta.data.items || [];
            const nomesEtapas = { ensaio: 'Ensaio', montagem: 'Montagem', evento: 'Evento', desmontagem: 'Desmontagem' };
            const horaDoEvento = event => {
                const inicio = event.start?.dateTime || '';
                return {
                    data: inicio.slice(0, 10),
                    hora: inicio.includes('T') ? inicio.split('T')[1].slice(0, 5) : ''
                };
            };

            for (const [key, valores] of Object.entries(agendamentoAExcluir.etapas)) {
                const itens = Array.isArray(valores) ? valores : [valores];
                for (let i = 0; i < itens.length; i++) {
                    const item = itens[i];
                    if (!item?.data || !item?.horario) continue;
                    const label = itens.length > 1 ? `${nomesEtapas[key]} ${i + 1}` : nomesEtapas[key];
                    const [horaInicio] = String(item.horario).split(' às ');
                    const sameSlot = event => {
                        const inicio = horaDoEvento(event);
                         const resumoEsperado = `${label}: ${agendamentoAExcluir.evento}`;
                         const resumoAtual = String(event.summary || '').replace(/^\[Em análise\]\s*/i, '').trim();
                         return resumoAtual === resumoEsperado
                            && inicio.data === item.data
                            && inicio.hora === horaInicio;
                    };
                    const matchesWithId = eventos.filter(event => {
                        if (!sameSlot(event)) return false;
                        const privateProps = event.extendedProperties?.private || {};
                        return String(privateProps.dac_inscricao_id || '') === String(agendamentoAExcluir.id);
                    });
                    const legacyMatches = eventos.filter(event => {
                        if (!sameSlot(event)) return false;
                        const privateProps = event.extendedProperties?.private || {};
                        if (privateProps.dac_inscricao_id) return false;
                        const descricao = String(event.description || '');
                        const emailMatch = Boolean(agendamentoAExcluir.email)
                            && descricao.toLowerCase().includes(String(agendamentoAExcluir.email).toLowerCase());
                        // Eventos criados antes de dac_inscricao_id podem ter
                        // qualquer um dos dois formatos oficiais de descrição.
                        // Não usamos apenas o e-mail porque registros antigos
                        // do fluxo oficial nem sempre o tinham na descrição.
                        const descricaoSistema = privateProps.dac_source === 'sistema'
                            || descricao.startsWith('Em análise\nLocal:')
                            || (descricao.includes('Proponente:') && descricao.includes('Local:'));
                        return emailMatch || descricaoSistema;
                    });
                    // Eventos novos são identificados pelo ID. Para eventos
                    // antigos, só usamos o fallback quando há uma única
                    // correspondência, evitando apagar o horário de outra
                    // inscrição com o mesmo nome e horário.
                    const matches = matchesWithId.length > 0
                        ? matchesWithId
                        : legacyMatches.length === 1 ? legacyMatches : [];
                    console.log(
                        `[Calendar] Exclusão ID ${agendamentoAExcluir.id}: ` +
                        `${eventos.length} eventos no calendário, ` +
                        `${matchesWithId.length} por ID, ${legacyMatches.length} legados ` +
                        `para "${label}: ${agendamentoAExcluir.evento}" ` +
                        `(${item.data} ${horaInicio})` +
                        (legacyMatches.length > 1 ? ' — ambíguo, preservado' : '')
                    );
                    for (const event of matches) {
                        try {
                            await calendar.events.delete({ auth: googleAuthClient, calendarId, eventId: event.id });
                            console.log(`✅ [Calendar] Evento deletado: ${event.summary} (${item.data} ${horaInicio})`);
                        } catch (err) {
                            eventosFalhos++;
                            console.error(`⚠️ [Calendar] Erro ao deletar evento ${event.id}:`, err.message);
                        }
                    }
                }
            }
        }

        // Só remove o registro que corresponde ao ID selecionado no painel.
        const filtrados = agendamentos.filter(a => String(a.id) !== String(id));
        await redis.set(AGENDAMENTOS_KEY, filtrados);
        console.log(`✅ [Redis] Agendamento ${id} removido.`);

        const nomeEvento = (agendamentoAExcluir.evento || '').trim().toLowerCase().replace(/\s+/g, '_');
        const emailNorm = (agendamentoAExcluir.email || '').trim().toLowerCase();
        const formsId = `forms_${emailNorm || 'noemail'}_${nomeEvento}`;
        await addToBlacklist(formsId).catch(() => {});
        await addToBlacklist(agendamentoAExcluir.id).catch(() => {});
        let avaliacoesRemovidas = 0;
        let falhaAoRemoverAvaliacoes = false;
        if (assessmentStore) {
            try {
                avaliacoesRemovidas = await assessmentStore.deleteByInscription(id);
            } catch (error) {
                falhaAoRemoverAvaliacoes = true;
                console.error(`⚠️ [Avaliações] Não foi possível limpar a inscrição ${id}:`, error.message);
            }
        }
        return { success: true, eventosFalhos, avaliacoesRemovidas, falhaAoRemoverAvaliacoes };
    } catch (error) {
        console.error('❌ [Redis] Erro ao deletar agendamento:', error.message);
    }
    return false;
};

const deleteLegacyCalendarEvents = async (inscricao) => {
    if (!googleAuthClient || !Array.isArray(inscricao?.calendarDates)) return 0;
    const nomesCalendarios = {
        'teatro carmen fossari': CALENDAR_IDS.teatro,
        'igre jinha da ufsc': CALENDAR_IDS.igrejinha,
        'igrejinha da ufsc': CALENDAR_IDS.igrejinha
    };
    let removidos = 0;
    const consultas = new Map();
    for (const item of inscricao.calendarDates) {
        if (!item?.data || !item?.horario || !item?.resumo) continue;
        const calendarId = nomesCalendarios[String(item.local || '').toLowerCase()]
            || CALENDAR_IDS.teatro;
        if (!consultas.has(calendarId)) consultas.set(calendarId, []);
        consultas.get(calendarId).push(item);
    }

    for (const [calendarId, itens] of consultas) {
        const resposta = await calendar.events.list({
            auth: googleAuthClient, calendarId, maxResults: 2500, singleEvents: true
        });
        const eventos = resposta.data.items || [];
        for (const item of itens) {
            const [horaInicio] = String(item.horario).split(' às ');
            const matches = eventos.filter(event => {
                const inicio = event.start?.dateTime || '';
                return event.summary === item.resumo
                    && inicio.slice(0, 10) === item.data
                    && inicio.includes('T')
                    && inicio.split('T')[1].slice(0, 5) === horaInicio;
            });
            for (const event of matches) {
                try {
                    await calendar.events.delete({ auth: googleAuthClient, calendarId, eventId: event.id });
                    removidos++;
                    console.log(`✅ [Calendar] Evento legado deletado: ${event.summary} (${item.data} ${horaInicio})`);
                } catch (error) {
                    console.error(`⚠️ [Calendar] Erro ao deletar evento legado ${event.id}:`, error.message);
                }
            }
        }
    }
    return removidos;
};

// Compatibilidade: nunca apagar vários registros só porque compartilham o e-mail.
const deleteAgendamentoByEmail = async (email) => {
    const agendamentos = await getAgendamentos();
    const encontrados = agendamentos.filter(a => (a.email || '').trim().toLowerCase() === String(email || '').trim().toLowerCase());
    if (encontrados.length !== 1) {
        console.warn(`⚠️ [Exclusão] E-mail corresponde a ${encontrados.length} registros; exclusão bloqueada sem ID.`);
        return false;
    }
    return deleteAgendamentoById(encontrados[0].id);
};

const initGoogleAuth = async () => {
    try {
        const serviceAccountKey = process.env.GOOGLE_SERVICE_ACCOUNT_KEY;
        if (serviceAccountKey) {
            const credentials = JSON.parse(serviceAccountKey);
            SERVICE_ACCOUNT_EMAIL = credentials.client_email || '';
            const auth = new google.auth.GoogleAuth({
                credentials: {
                    client_email: credentials.client_email,
                    private_key: credentials.private_key,
                },
                scopes: [
                    'https://www.googleapis.com/auth/calendar',
                    'https://www.googleapis.com/auth/spreadsheets.readonly',
                    'https://www.googleapis.com/auth/drive.readonly',
                    'https://www.googleapis.com/auth/drive.file',
                    'https://www.googleapis.com/auth/documents'
                ],
            });
            googleAuthClient = await auth.getClient();
            console.log('✅ [Google] Autenticação configurada com sucesso.');
        }
    } catch (error) {
        console.error('❌ [Google] Erro ao configurar autenticação:', error.message);
    }
};

initGoogleAuth().catch(err => console.error('❌ [initGoogleAuth] Falha na inicialização:', err.message));

const calendar = google.calendar({ version: 'v3' });
const sheets = google.sheets({ version: 'v4' });
const drive = google.drive({ version: 'v3' });
const docs = google.docs({ version: 'v1' });
const GOOGLE_NOTAS_FOLDER_ID = String(process.env.GOOGLE_NOTAS_FOLDER_ID || '').trim();
const GOOGLE_NOTAS_WEBHOOK_URL = String(process.env.GOOGLE_NOTAS_WEBHOOK_URL || '').trim();
const GOOGLE_NOTAS_WEBHOOK_SECRET = String(process.env.GOOGLE_NOTAS_WEBHOOK_SECRET || '').trim();
let SPREADSHEET_ID = '1FFjm8WMtLGbWqFDsSwtkFfuuCaN9zNzi7RB7Z68CZAo';
let FORMS_LINK = 'https://docs.google.com/forms/d/e/1FAIpQLSemUx54pVFiR-lyYql3Imyp82SzPaecsVIMCfFDP5-VPJ97mw/viewform?usp=dialog';
let PERMITIR_DISPUTA = true; // Padrão é permitir disputa conforme comportamento atual
let UNIFICAR_ESPACOS = true; // Preserva a regra atual entre Teatro e Igrejinha
let HORARIOS_LIMITES = {
    ensaio: { inicio: '08:00', fim: '21:00' },
    montagem: { inicio: '08:00', fim: '21:00' },
    desmontagem: { inicio: '08:00', fim: '21:00' }
};
let DATAS_BLOQUEADAS = [];
let DATAS_LIBERADAS = [];
let TITULO_PAGINA_AGENDAMENTO = 'Inscrição de Projeto';
let AVALIACOES_NECESSARIAS = 3;
let AVALIACOES_NECESSARIAS_MODO = 'automatico';
// O modo unificado é o padrão permanente. O modo de 2 etapas só pode ser
// ativado com a chave explícita de emergência abaixo.
const MODO_2_ETAPAS_CHAVE_EMERGENCIA = 'DAC-EMERGENCIA-MODO-2-ETAPAS';
let MODO_INSCRICAO = 'unificado';
const RESPONSAVEL_TERMO_NOME_PADRAO = 'Andréa Búrigo Ventura';
let RESPONSAVEL_TERMO_NOME = RESPONSAVEL_TERMO_NOME_PADRAO;
let BOTOES_HOME = {
    interno: { ativo: false, texto: 'Edital Interno' },
    externo: { ativo: true,  texto: 'Edital de Ocupação dos Espaços do DAC 2026' },
    ensaio:  { ativo: false, texto: 'Agendar Apenas Ensaio' }
};
let MENSAGEM_BOTOES_DESATIVADOS = 'As inscrições estão encerradas no momento.';
let MOSTRAR_BOTOES_DESATIVADOS = true;
const MENSAGEM_DIVULGACAO_PADRAO_ANTIGA = "Olá, {{nome}}\nPara viabilizar a divulgação do seu evento nas mídias institucionais da UFSC, solicitamos o envio de fotos, release e uma síntese do evento contendo as informações essenciais (o quê, onde, quando e quanto custa) para os seguintes e-mails: divulgadac@contato.ufsc.br e  ivo.caoe@ufsc.br\n\nRessaltamos que esse envio deve ocorrer com, no mínimo, 7 (sete) dias de antecedência em relação à data de realização do evento, a fim de viabilizar sua inclusão em nossas mídias.\nEm caso de dúvidas sobre o processo de divulgação, solicitamos que o contato seja feito diretamente com os e-mails informados acima.";
const MENSAGEM_DIVULGACAO_PADRAO = "Olá, {{nome}}\nPara viabilizar a divulgação do seu evento nas mídias institucionais da UFSC, solicitamos o envio de fotos, release e uma síntese do evento com as informações essenciais (o quê, onde, quando e quanto custa) pelo formulário seguro desta mensagem. Após o envio, o sistema encaminhará os materiais para divulgadac@contato.ufsc.br e ivo.caoe@ufsc.br e registrará o recebimento.\n\nEnvie os materiais, preferencialmente, com no mínimo 7 (sete) dias de antecedência em relação à data do evento, para viabilizar a inclusão nas mídias institucionais.\nEm caso de dúvidas, entre em contato com os endereços informados.";
let MENSAGEM_DIVULGACAO = MENSAGEM_DIVULGACAO_PADRAO;
let SOMENTE_FINSEMANA = false; // Se true, inscrições só são aceitas de qui a dom
let BLOQUEAR_MANHA_FIMDESEMANA = false; // Se true, bloqueia os horários da manhã (8h às 12h30) aos sábados e domingos

const CONFIG_KEY = 'agendamentos_config';

// Projetos do DAC oferecidos no formulário de inscrição (lista editável no
// admin, em Configurações → Formulários). Chave própria no Redis para a
// gravação geral de configurações nunca apagar a lista.
const PROJETOS_DAC_KEY = 'projetos_dac';
async function obterProjetosDac() {
    if (redis) {
        try {
            const projetos = normalizarProjetosDac(parseRedisValue(await redis.get(PROJETOS_DAC_KEY)));
            if (projetos) return projetos;
        } catch (error) {
            console.warn('[Projetos DAC] Não foi possível ler a lista do Redis:', error.message);
        }
    }
    return PROJETOS_DAC_PADRAO.map(projeto => ({ ...projeto }));
}
async function obterNumeroAvaliadoresCadastrados() {
    if (!redis) return null;
    try {
        const avaliadores = parseRedisValue(await redis.get('avaliadores'));
        // Somente leitura não conta: o modo automático exige uma avaliação de
        // cada avaliador com direito a voto.
        return contarAvaliadoresComDireitoAVoto(avaliadores);
    } catch (error) {
        console.warn('[Avaliações] Não foi possível contar os avaliadores cadastrados:', error.message);
        return null;
    }
}

async function obterAvaliacoesNecessariasEfetivas(configs = {}) {
    const numeroAvaliadores = await obterNumeroAvaliadoresCadastrados();
    return resolveRequiredEvaluationCount({
        mode: configs.avaliacoesNecessariasModo ?? AVALIACOES_NECESSARIAS_MODO,
        manualCount: configs.avaliacoesNecessarias ?? AVALIACOES_NECESSARIAS,
        evaluatorCount: numeroAvaliadores
    });
}

const normalizarModoInscricao = (modo, chaveEmergencia = '') => {
    if (modo === 'unificado') return 'unificado';
    if (modo === 'duas-etapas' && String(chaveEmergencia).trim() === MODO_2_ETAPAS_CHAVE_EMERGENCIA) return 'duas-etapas';
    return 'unificado';
};
const normalizarBooleano = (valor, padrao) => {
    if (typeof valor === 'boolean') return valor;
    if (typeof valor === 'string') {
        const texto = valor.trim().toLowerCase();
        if (['false', '0', 'nao', 'não', 'off'].includes(texto)) return false;
        if (['true', '1', 'sim', 'on'].includes(texto)) return true;
    }
    return valor === undefined || valor === null ? padrao : Boolean(valor);
};

const escaparTextoHtml = valor => String(valor ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

// A página ainda sincroniza as configurações pelo JavaScript, mas os valores
// principais também são aplicados no HTML inicial para evitar o flash dos
// padrões enquanto a primeira chamada à API não termina.
const prepararPaginaInicial = (html, configs) => {
    const padroes = {
        interno: { ativo: false, texto: 'Edital Interno', id: 'btnHomeInterno' },
        externo: { ativo: true, texto: 'Edital de Ocupação dos Espaços do DAC 2026', id: 'btnHomeExterno' },
        ensaio: { ativo: false, texto: 'Agendar Apenas Ensaio', id: 'btnHomeEnsaio' }
    };
    const botoes = configs.botoesHome || {};
    const mostrarDesativados = configs.mostrarBotoesDesativados !== false;
    let pagina = html;

    Object.values(padroes).forEach(padrao => {
        const botao = { ...padrao, ...(botoes[padrao.id.replace('btnHome', '').toLowerCase()] || {}) };
        const seletor = new RegExp(`(<button\\b[^>]*\\bid="${padrao.id}"[^>]*>)[\\s\\S]*?(</button>)`, 'i');
        pagina = pagina.replace(seletor, (_match, abertura, fechamento) => (
            `${abertura}${escaparTextoHtml(botao.texto || padrao.texto)}${fechamento}`
        ));
    });

    if (!mostrarDesativados) {
        const idsOcultos = Object.values(padroes)
            .filter(padrao => !(botoes[padrao.id.replace('btnHome', '').toLowerCase()] || {}).ativo)
            .map(padrao => `#${padrao.id}`)
            .join(',');
        if (idsOcultos) {
            pagina = pagina.replace('</head>', `<style id="server-home-config">${idsOcultos}{display:none !important}</style></head>`);
        }
    }
    return pagina;
};

const normalizarDatasConfiguracao = value => Array.isArray(value)
    ? [...new Set(value.map(data => String(data || '').trim()).filter(data => /^\d{4}-\d{2}-\d{2}$/.test(data)))].sort()
    : [];

const getConfigs = async (caller = 'unknown') => {
    console.log(`[getConfigs] chamado por: ${caller} | redis disponível: ${!!redis}`);
    try {
        if (redis) {
            const data = await redis.get(CONFIG_KEY);
            console.log(`[getConfigs] raw Redis value type: ${typeof data} | null? ${data === null}`);
            if (data) {
                const configs = parseRedisValue(data);
                const prevSheet = SPREADSHEET_ID;
                const prevForms = FORMS_LINK;
                SPREADSHEET_ID = extractSpreadsheetId(configs.spreadsheetId) || SPREADSHEET_ID;
                FORMS_LINK = configs.formsLink || FORMS_LINK;
                PERMITIR_DISPUTA = normalizarBooleano(configs.permitirDisputa, true);
                UNIFICAR_ESPACOS = normalizarBooleano(configs.unificarEspacos, true);
                SOMENTE_FINSEMANA = normalizarBooleano(configs.somenteFinaisDeSemana, false);
                BLOQUEAR_MANHA_FIMDESEMANA = normalizarBooleano(configs.bloquearManhaFimDeSemana, false);
                HORARIOS_LIMITES = configs.horariosLimites || HORARIOS_LIMITES;
                DATAS_BLOQUEADAS = normalizarDatasConfiguracao(configs.datasBloqueadas);
                DATAS_LIBERADAS = normalizarDatasConfiguracao(configs.datasLiberadas);
                TITULO_PAGINA_AGENDAMENTO = configs.tituloPaginaAgendamento || TITULO_PAGINA_AGENDAMENTO;
                MODO_INSCRICAO = normalizarModoInscricao(configs.modoInscricao, configs.modoInscricaoEmergencia);
                if (configs.avaliacoesNecessarias !== undefined) {
                    AVALIACOES_NECESSARIAS = normalizeManualEvaluationCount(configs.avaliacoesNecessarias);
                }
                AVALIACOES_NECESSARIAS_MODO = normalizeEvaluationMode(configs.avaliacoesNecessariasModo);
                if (typeof configs.responsavelTermoNome === 'string' && configs.responsavelTermoNome.trim()) {
                    RESPONSAVEL_TERMO_NOME = configs.responsavelTermoNome.trim();
                }
                if (configs.botoesHome && typeof configs.botoesHome === 'object') {
                    BOTOES_HOME = {
                        interno: { ...BOTOES_HOME.interno, ...(configs.botoesHome.interno || {}) },
                        externo: { ...BOTOES_HOME.externo, ...(configs.botoesHome.externo || {}) },
                        ensaio:  { ...BOTOES_HOME.ensaio,  ...(configs.botoesHome.ensaio  || {}) }
                    };
                }
                if (configs.mensagemBotoesDesativados !== undefined) {
                    MENSAGEM_BOTOES_DESATIVADOS = configs.mensagemBotoesDesativados || MENSAGEM_BOTOES_DESATIVADOS;
                }
                if (configs.mostrarBotoesDesativados !== undefined) {
                    MOSTRAR_BOTOES_DESATIVADOS = normalizarBooleano(configs.mostrarBotoesDesativados, true);
                }
                if (prevSheet !== SPREADSHEET_ID || prevForms !== FORMS_LINK) {
                    console.log(`[getConfigs] ✅ Config carregada do Redis — sheet: ${SPREADSHEET_ID} | forms: ${FORMS_LINK?.slice(0,60)}`);
                } else {
                    console.log(`[getConfigs] ✅ Config do Redis sem mudança — sheet: ${SPREADSHEET_ID}`);
                }
                return {
                    spreadsheetId: SPREADSHEET_ID,
                    formsLink: FORMS_LINK,
                    permitirDisputa: PERMITIR_DISPUTA,
                    unificarEspacos: UNIFICAR_ESPACOS,
                    somenteFinaisDeSemana: SOMENTE_FINSEMANA,
                    bloquearManhaFimDeSemana: BLOQUEAR_MANHA_FIMDESEMANA,
                    horariosLimites: HORARIOS_LIMITES,
                    datasBloqueadas: DATAS_BLOQUEADAS,
                    datasLiberadas: DATAS_LIBERADAS,
                    tituloPaginaAgendamento: TITULO_PAGINA_AGENDAMENTO,
                    modoInscricao: MODO_INSCRICAO,
                    avaliacoesNecessarias: AVALIACOES_NECESSARIAS,
                    avaliacoesNecessariasModo: AVALIACOES_NECESSARIAS_MODO,
                    responsavelTermoNome: RESPONSAVEL_TERMO_NOME || RESPONSAVEL_TERMO_NOME_PADRAO,
                    botoesHome: BOTOES_HOME,
                    mensagemBotoesDesativados: MENSAGEM_BOTOES_DESATIVADOS,
                    mostrarBotoesDesativados: MOSTRAR_BOTOES_DESATIVADOS,
                    mensagemDivulgacao: MENSAGEM_DIVULGACAO
                };
            } else {
                console.warn(`[getConfigs] ⚠️ Nenhum valor encontrado no Redis para chave "${CONFIG_KEY}" — usando padrões em memória`);
            }
        } else {
            console.warn('[getConfigs] ⚠️ Redis indisponível — retornando valores em memória');
        }
    } catch (error) {
        console.error('[getConfigs] ❌ Erro ao buscar configurações:', error.message, error.stack);
    }
    console.log(`[getConfigs] fallback — sheet: ${SPREADSHEET_ID} | forms: ${FORMS_LINK?.slice(0,60)}`);
    return {
        spreadsheetId: SPREADSHEET_ID,
        formsLink: FORMS_LINK,
        permitirDisputa: PERMITIR_DISPUTA,
        unificarEspacos: UNIFICAR_ESPACOS,
        somenteFinaisDeSemana: SOMENTE_FINSEMANA,
        bloquearManhaFimDeSemana: BLOQUEAR_MANHA_FIMDESEMANA,
        horariosLimites: HORARIOS_LIMITES,
        datasBloqueadas: DATAS_BLOQUEADAS,
                    datasLiberadas: DATAS_LIBERADAS,
        tituloPaginaAgendamento: TITULO_PAGINA_AGENDAMENTO,
        modoInscricao: MODO_INSCRICAO,
        avaliacoesNecessarias: AVALIACOES_NECESSARIAS,
        avaliacoesNecessariasModo: AVALIACOES_NECESSARIAS_MODO,
        responsavelTermoNome: RESPONSAVEL_TERMO_NOME || RESPONSAVEL_TERMO_NOME_PADRAO,
        botoesHome: BOTOES_HOME,
        mensagemBotoesDesativados: MENSAGEM_BOTOES_DESATIVADOS,
        mostrarBotoesDesativados: MOSTRAR_BOTOES_DESATIVADOS,
        mensagemDivulgacao: MENSAGEM_DIVULGACAO
    };
};

const extractSpreadsheetId = (input) => {
    if (!input) return null;
    let id = input.trim();

    // Se for uma URL completa do Google Sheets
    if (id.includes('/d/')) {
        const match = id.match(/\/d\/([a-zA-Z0-9-_]+)/);
        if (match) return match[1];
    }

    // Se for um link que começa direto pelo ID (ex: 1cQ0w.../edit)
    if (id.includes('/')) {
        return id.split('/')[0];
    }

    return id;
};

const saveConfigs = async (configs) => {
    console.log(`[saveConfigs] iniciando — redis: ${!!redis} | sheet recebido: ${configs.spreadsheetId} | forms recebido: ${(configs.formsLink||'').slice(0,60)}`);
    try {
        // Extrair o ID caso tenham colado a URL completa
        const cleanSpreadsheetId = extractSpreadsheetId(configs.spreadsheetId);

        // Atualiza em memória primeiro
        SPREADSHEET_ID = cleanSpreadsheetId || SPREADSHEET_ID;
        FORMS_LINK = configs.formsLink || FORMS_LINK;
        if (configs.permitirDisputa !== undefined) {
            PERMITIR_DISPUTA = configs.permitirDisputa;
        }
        if (configs.unificarEspacos !== undefined) {
            UNIFICAR_ESPACOS = normalizarBooleano(configs.unificarEspacos, true);
        }
        if (configs.somenteFinaisDeSemana !== undefined) {
            SOMENTE_FINSEMANA = configs.somenteFinaisDeSemana;
        }
        if (configs.bloquearManhaFimDeSemana !== undefined) {
            BLOQUEAR_MANHA_FIMDESEMANA = normalizarBooleano(configs.bloquearManhaFimDeSemana, false);
        }
        if (configs.horariosLimites) {
            HORARIOS_LIMITES = configs.horariosLimites;
        }
        if (configs.datasBloqueadas !== undefined) {
            DATAS_BLOQUEADAS = normalizarDatasConfiguracao(configs.datasBloqueadas);
        }
        if (configs.datasLiberadas !== undefined) {
            DATAS_LIBERADAS = normalizarDatasConfiguracao(configs.datasLiberadas);
        }
        if (configs.tituloPaginaAgendamento !== undefined) {
            TITULO_PAGINA_AGENDAMENTO = (configs.tituloPaginaAgendamento || '').trim() || 'Inscrição de Projeto';
        }
        if (configs.modoInscricao !== undefined) {
            MODO_INSCRICAO = normalizarModoInscricao(configs.modoInscricao, configs.modoInscricaoEmergencia);
        }
        if (configs.avaliacoesNecessarias !== undefined) {
            AVALIACOES_NECESSARIAS = normalizeManualEvaluationCount(configs.avaliacoesNecessarias);
        }
        if (configs.avaliacoesNecessariasModo !== undefined) {
            AVALIACOES_NECESSARIAS_MODO = normalizeEvaluationMode(configs.avaliacoesNecessariasModo);
        }
        if (configs.responsavelTermoNome !== undefined) {
            const nome = String(configs.responsavelTermoNome || '').trim();
            if (nome) RESPONSAVEL_TERMO_NOME = nome;
        }
        if (configs.botoesHome && typeof configs.botoesHome === 'object') {
            const norm = (b, padraoTexto) => ({
                ativo: !!(b && b.ativo),
                texto: ((b && typeof b.texto === 'string' ? b.texto : '') || '').trim() || padraoTexto,
                dataInicio: (b && typeof b.dataInicio === 'string' && b.dataInicio) ? b.dataInicio : null
            });
            BOTOES_HOME = {
                interno: norm(configs.botoesHome.interno, 'Edital Interno'),
                externo: norm(configs.botoesHome.externo, 'Edital de Ocupação dos Espaços do DAC 2026'),
                ensaio:  norm(configs.botoesHome.ensaio,  'Agendar Apenas Ensaio')
            };
        }
        if (configs.mensagemBotoesDesativados !== undefined) {
            MENSAGEM_BOTOES_DESATIVADOS = (configs.mensagemBotoesDesativados || '').trim() || MENSAGEM_BOTOES_DESATIVADOS;
        }
        if (configs.mostrarBotoesDesativados !== undefined) {
            MOSTRAR_BOTOES_DESATIVADOS = normalizarBooleano(configs.mostrarBotoesDesativados, true);
        }
        if (configs.mensagemDivulgacao !== undefined) {
            const mensagemConfigurada = String(configs.mensagemDivulgacao || '').trim();
            MENSAGEM_DIVULGACAO = mensagemConfigurada === MENSAGEM_DIVULGACAO_PADRAO_ANTIGA
                ? MENSAGEM_DIVULGACAO_PADRAO
                : (mensagemConfigurada || MENSAGEM_DIVULGACAO_PADRAO);
        }

        if (redis) {
            const configToSave = {
                spreadsheetId: cleanSpreadsheetId,
                formsLink: FORMS_LINK,
                permitirDisputa: PERMITIR_DISPUTA,
                unificarEspacos: UNIFICAR_ESPACOS,
                somenteFinaisDeSemana: SOMENTE_FINSEMANA,
                bloquearManhaFimDeSemana: BLOQUEAR_MANHA_FIMDESEMANA,
                horariosLimites: HORARIOS_LIMITES,
                datasBloqueadas: DATAS_BLOQUEADAS,
                    datasLiberadas: DATAS_LIBERADAS,
                tituloPaginaAgendamento: TITULO_PAGINA_AGENDAMENTO,
                modoInscricao: MODO_INSCRICAO,
                ...(MODO_INSCRICAO === 'duas-etapas' ? { modoInscricaoEmergencia: MODO_2_ETAPAS_CHAVE_EMERGENCIA } : {}),
                avaliacoesNecessarias: AVALIACOES_NECESSARIAS,
                avaliacoesNecessariasModo: AVALIACOES_NECESSARIAS_MODO,
                responsavelTermoNome: RESPONSAVEL_TERMO_NOME,
                botoesHome: BOTOES_HOME,
                mensagemBotoesDesativados: MENSAGEM_BOTOES_DESATIVADOS,
                mostrarBotoesDesativados: MOSTRAR_BOTOES_DESATIVADOS,
                mensagemDivulgacao: MENSAGEM_DIVULGACAO
            };
            console.log(`[saveConfigs] gravando no Redis — sheet: ${cleanSpreadsheetId} | forms: ${FORMS_LINK?.slice(0,60)}`);
            const setResult = await redis.set(CONFIG_KEY, configToSave);
            console.log(`[saveConfigs] ✅ redis.set resultado: ${JSON.stringify(setResult)}`);
            // Verificação imediata: re-lê do Redis para confirmar persistência
            const verify = await redis.get(CONFIG_KEY);
            const vParsed = parseRedisValue(verify);
            console.log(`[saveConfigs] verificação pós-set — sheet lido: ${vParsed?.spreadsheetId} | forms lido: ${(vParsed?.formsLink||'').slice(0,60)}`);
        } else {
            console.warn('[saveConfigs] ⚠️ Redis indisponível — salvo apenas em memória. Não persistirá entre reinicializações!');
        }
        return true;
    } catch (error) {
        console.error('[saveConfigs] ❌ Erro:', error.message, error.stack);
    }
    return false;
};

// Carregar configurações iniciais
getConfigs('startup').catch(err => console.error('❌ [startup] Erro ao carregar configs:', err.message));

const createCalendarEvent = async (summary, description, date, timeRange, calendarId = CALENDAR_IDS.teatro, inscriptionId = null) => {
    if (!googleAuthClient) await initGoogleAuth();
    try {
        const [startTime, endTime] = timeRange.split(' às ');
        const startDateTimeStr = `${date}T${startTime}:00-03:00`;
        const endDateTimeStr = `${date}T${endTime}:00-03:00`;
        const event = {
            summary: summary,
            description: description,
            start: { dateTime: startDateTimeStr, timeZone: 'America/Sao_Paulo' },
            end: { dateTime: endDateTimeStr, timeZone: 'America/Sao_Paulo' },
            extendedProperties: {
                private: {
                    dac_source: 'sistema',
                    ...(inscriptionId ? { dac_inscricao_id: String(inscriptionId) } : {})
                }
            }
        };
        const response = await calendar.events.insert({
            auth: googleAuthClient,
            calendarId: calendarId,
            resource: event,
        });
        return response.data;
    } catch (error) {
        console.error(`❌ [Google] Erro ao criar evento:`, error.message);
        return null;
    }
};

const atualizarDescricaoEventosInscricao = async (agendamento, descricao) => {
    const id = String(agendamento?.id || '').trim();
    const calendarId = agendamento?.calendarId
        || CALENDAR_IDS[(agendamento?.local || 'teatro').toLowerCase()]
        || CALENDAR_IDS.teatro;
    if (!id || !String(descricao || '').trim()) return { updated: 0, total: 0 };

    let events = [];
    let updated = 0;
    let total = 0;
    try {
        if (!googleAuthClient) await initGoogleAuth();
        if (!googleAuthClient) throw new Error('Autenticação do Google Calendar indisponível.');

        let pageToken;
        do {
            const response = await calendar.events.list({
                auth: googleAuthClient,
                calendarId,
                maxResults: 2500,
                privateExtendedProperty: [
                    'dac_source=sistema',
                    `dac_inscricao_id=${id}`
                ],
                ...(pageToken ? { pageToken } : {})
            });
            events.push(...(response.data.items || []));
            pageToken = response.data.nextPageToken;
        } while (pageToken);

        const eventosUnicos = [...new Map(events.filter(event => event.id).map(event => [event.id, event])).values()];
        total = eventosUnicos.length;
        for (const event of eventosUnicos) {
            await calendar.events.patch({
                auth: googleAuthClient,
                calendarId,
                eventId: event.id,
                resource: { description: descricao }
            });
            updated++;
        }

        if (updated === 0) {
            console.warn(`⚠️ [Calendar] Nenhum evento encontrado para atualizar a sinopse da inscrição ${id}.`);
        } else {
            console.log(`✅ [Calendar] Sinopse atualizada em ${updated} evento(s) da inscrição ${id}.`);
        }
        return { updated, total };
    } catch (error) {
        console.error(`⚠️ [Calendar] Não foi possível atualizar a sinopse da inscrição ${id}:`, error.message);
        return { updated, total, error: error.message };
    }
};

const atualizarCalendarioComSinopseInscricao = async (agendamento) => {
    if (agendamento?.inscricaoTeste !== true) return null;

    const sinopse = String(agendamento.segundaEtapaTeste?.sinopse || '').trim();
    if (!sinopse) {
        console.warn(`⚠️ [Calendar] Inscrição unificada ${agendamento.id} sem sinopse salva; descrição não alterada.`);
        return false;
    }

    const resultado = await atualizarDescricaoEventosInscricao(
        agendamento,
        `Sinopse/descrição da proposta:\n${sinopse}`
    );
    return resultado.total > 0 && resultado.updated === resultado.total;
};

// Endpoint de diagnóstico — mostra estado do Redis e configuração em memória
app.get('/api/debug', async (req, res) => {
    const env = {
        UPSTASH_REDIS_REST_URL: process.env.UPSTASH_REDIS_REST_URL ? `${process.env.UPSTASH_REDIS_REST_URL.slice(0, 30)}...` : '❌ NÃO DEFINIDO',
        UPSTASH_REDIS_REST_TOKEN: process.env.UPSTASH_REDIS_REST_TOKEN ? '✅ definido' : '❌ NÃO DEFINIDO',
        GOOGLE_SERVICE_ACCOUNT_KEY: process.env.GOOGLE_SERVICE_ACCOUNT_KEY ? '✅ definido' : '❌ NÃO DEFINIDO',
        GOOGLE_NOTAS_FOLDER_ID: GOOGLE_NOTAS_FOLDER_ID ? '✅ definido' : '❌ NÃO DEFINIDO',
        GOOGLE_NOTAS_WEBHOOK_URL: GOOGLE_NOTAS_WEBHOOK_URL ? '✅ definido' : '❌ NÃO DEFINIDO',
        BREVO_API_KEY: process.env.BREVO_API_KEY ? '✅ definido' : '❌ NÃO DEFINIDO',
        SENDER_EMAIL: process.env.SENDER_EMAIL || '❌ NÃO DEFINIDO',
        ADMIN_EMAIL: process.env.ADMIN_EMAIL || '❌ NÃO DEFINIDO',
        NODE_ENV: process.env.NODE_ENV || 'não definido',
    };
    let redisRaw = null;
    let redisParsed = null;
    let redisError = null;
    try {
        if (redis) {
            redisRaw = await redis.get(CONFIG_KEY);
            redisParsed = parseRedisValue(redisRaw);
        }
    } catch(e) {
        redisError = e.message;
    }
    const inMemory = {
        SPREADSHEET_ID,
        FORMS_LINK: FORMS_LINK?.slice(0, 80),
        PERMITIR_DISPUTA,
        TITULO_PAGINA_AGENDAMENTO,
        AVALIACOES_NECESSARIAS,
    };
    const redisStored = redisParsed ? {
        spreadsheetId: redisParsed.spreadsheetId,
        formsLink: (redisParsed.formsLink || '').slice(0, 80),
        permitirDisputa: redisParsed.permitirDisputa,
    } : null;
    console.log('[/api/debug] estado atual:', JSON.stringify({ env, inMemory, redisStored, redisError }));
    res.json({
        ts: new Date().toISOString(),
        redis_disponivel: !!redis,
        redis_error: redisError,
        env_vars: env,
        in_memory: inMemory,
        redis_stored: redisStored,
        match: redisStored ? (redisStored.spreadsheetId === inMemory.SPREADSHEET_ID && redisStored.formsLink === inMemory.FORMS_LINK?.slice(0,80)) : null,
    });
});

// Rota para obter configurações (pública para o site poder pegar o link do forms)
app.get('/api/config', async (req, res) => {
    const configs = await getConfigs('GET /api/config');
    const avaliacoesNecessariasEfetivas = await obterAvaliacoesNecessariasEfetivas(configs);
    const projetosDac = await obterProjetosDac();
    res.json({ ...configs, avaliacoesNecessariasEfetivas, projetosDac });
});

// Salva a lista de projetos do DAC do formulário de inscrição (ativar,
// desativar e adicionar projetos, com link opcional).
app.post('/api/admin/projetos-dac', requireAdminSession, async (req, res) => {
    const projetos = normalizarProjetosDac(req.body?.projetos);
    if (!projetos) {
        return res.status(400).json({ success: false, error: 'Informe a lista de projetos do DAC.' });
    }
    if (!redis) {
        return res.status(500).json({ success: false, error: 'Redis indisponível; a lista não pôde ser persistida.' });
    }
    try {
        await redis.set(PROJETOS_DAC_KEY, projetos);
        const verificado = normalizarProjetosDac(parseRedisValue(await redis.get(PROJETOS_DAC_KEY)));
        if (JSON.stringify(verificado) !== JSON.stringify(projetos)) {
            return res.status(500).json({ success: false, error: 'O servidor não confirmou a lista de projetos.' });
        }
        res.json({ success: true, projetos });
    } catch (error) {
        console.error('[Projetos DAC] ❌ Erro ao salvar:', error.message);
        res.status(500).json({ success: false, error: 'Falha ao persistir a lista de projetos.' });
    }
});

// Rota para salvar configurações (administrativa)
app.post('/api/admin/config', async (req, res) => {
    const { spreadsheetId, formsLink, permitirDisputa, unificarEspacos, somenteFinaisDeSemana, bloquearManhaFimDeSemana, horariosLimites, datasBloqueadas, datasLiberadas, tituloPaginaAgendamento, modoInscricao, modoInscricaoEmergencia, botoesHome, mensagemBotoesDesativados, mostrarBotoesDesativados, mensagemDivulgacao, avaliacoesNecessarias, avaliacoesNecessariasModo, responsavelTermoNome } = req.body;
    // PermitirDisputa pode ser booleano, então verificamos se é undefined
    if (!spreadsheetId || !formsLink) {
        return res.status(400).json({ error: 'Campos obrigatórios ausentes' });
    }
    if (modoInscricao === 'duas-etapas' && String(modoInscricaoEmergencia || '').trim() !== MODO_2_ETAPAS_CHAVE_EMERGENCIA) {
        return res.status(403).json({ success: false, error: 'O modo de 2 etapas está bloqueado. Informe a chave de emergência autorizada.' });
    }
    const success = await saveConfigs({ spreadsheetId, formsLink, permitirDisputa, unificarEspacos, somenteFinaisDeSemana, bloquearManhaFimDeSemana, horariosLimites, datasBloqueadas, datasLiberadas, tituloPaginaAgendamento, modoInscricao, modoInscricaoEmergencia, botoesHome, mensagemBotoesDesativados, mostrarBotoesDesativados, mensagemDivulgacao, avaliacoesNecessarias, avaliacoesNecessariasModo, responsavelTermoNome });
    if (!success) return res.status(500).json({ success: false, error: 'Falha ao persistir no Redis. Verifique as credenciais UPSTASH.' });
    res.json({ success });
});

// Salva o controle da visibilidade dos botões sem depender dos demais campos
// do painel. O valor false precisa ser tratado como uma escolha explícita.
app.post('/api/admin/home-buttons', async (req, res) => {
    const {
        botoesHome,
        mensagemBotoesDesativados,
        mostrarBotoesDesativados
    } = req.body || {};

    if (mostrarBotoesDesativados === undefined) {
        return res.status(400).json({ error: 'Informe se os botões desativados devem ser exibidos.' });
    }
    if (!redis) {
        return res.status(500).json({ error: 'Redis indisponível; a configuração não pôde ser persistida.' });
    }

    const mostrar = normalizarBooleano(mostrarBotoesDesativados, true);
    try {
        const atual = parseRedisValue(await redis.get(CONFIG_KEY)) || {};
        const configToSave = {
            ...atual,
            mostrarBotoesDesativados: mostrar
        };
        if (botoesHome && typeof botoesHome === 'object') {
            configToSave.botoesHome = botoesHome;
        }
        if (typeof mensagemBotoesDesativados === 'string') {
            configToSave.mensagemBotoesDesativados = mensagemBotoesDesativados.trim() || MENSAGEM_BOTOES_DESATIVADOS;
        }

        await redis.set(CONFIG_KEY, configToSave);
        const verificado = parseRedisValue(await redis.get(CONFIG_KEY)) || {};
        if (verificado.mostrarBotoesDesativados !== mostrar) {
            return res.status(500).json({ error: 'O servidor não confirmou o status dos botões.' });
        }

        MOSTRAR_BOTOES_DESATIVADOS = mostrar;
        if (configToSave.botoesHome && typeof configToSave.botoesHome === 'object') {
            BOTOES_HOME = configToSave.botoesHome;
        }
        if (configToSave.mensagemBotoesDesativados) {
            MENSAGEM_BOTOES_DESATIVADOS = configToSave.mensagemBotoesDesativados;
        }

        res.json({
            success: true,
            mostrarBotoesDesativados: mostrar
        });
    } catch (error) {
        console.error('[home-buttons] ❌ Erro ao salvar:', error.message);
        res.status(500).json({ error: 'Falha ao persistir o status dos botões.' });
    }
});

// Salva somente o nome da representante, sem depender dos demais campos do painel.
// Isso evita que uma configuração antiga ou incompleta sobrescreva este valor.
app.post('/api/admin/termo-responsavel', async (req, res) => {
    const nome = String(req.body?.responsavelTermoNome || '').trim();
    if (!nome) {
        return res.status(400).json({ error: 'Informe o nome completo da representante.' });
    }

    try {
        RESPONSAVEL_TERMO_NOME = nome;
        if (!redis) {
            return res.status(500).json({ success: false, error: 'Redis indisponível; o nome não pôde ser persistido.' });
        }

        const atualRaw = await redis.get(CONFIG_KEY);
        const atual = parseRedisValue(atualRaw) || {};
        const configToSave = {
            ...atual,
            responsavelTermoNome: nome
        };
        await redis.set(CONFIG_KEY, configToSave);

        const verificado = parseRedisValue(await redis.get(CONFIG_KEY)) || {};
        if (String(verificado.responsavelTermoNome || '').trim() !== nome) {
            return res.status(500).json({ success: false, error: 'O nome não foi confirmado no armazenamento.' });
        }

        console.log(`[termo-responsavel] ✅ Nome persistido: ${nome}`);
        return res.json({ success: true, responsavelTermoNome: nome });
    } catch (error) {
        console.error('[termo-responsavel] ❌ Erro ao salvar:', error.message);
        return res.status(500).json({ success: false, error: 'Falha ao persistir o nome da representante.' });
    }
});

app.get('/api/disponibilidade', async (req, res) => {
    if (!googleAuthClient) await initGoogleAuth();
    try {
        const { start, end } = req.query;
        const timeMin = start || new Date().toISOString();
        const timeMax = end || new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString();
        const calendarIds = [...new Set(Object.values(CALENDAR_IDS).filter(Boolean))];
        const [responses, agendamentos] = await Promise.all([
            Promise.all(calendarIds.map(async calendarId => ({
                calendarId,
                response: await calendar.events.list({
                    auth: googleAuthClient,
                    calendarId,
                    timeMin,
                    timeMax,
                    singleEvents: true,
                    orderBy: 'startTime',
                    maxResults: 2500
                })
            }))),
            getAgendamentos()
        ]);
        const officializedRegistrationIds = new Set(
            agendamentos
                .filter(item => horariosHomologados(item) && item?.id)
                .map(item => String(item.id))
        );
        const eventosCalendario = responses.flatMap(({ response }) => response.data.items || []);
        const idsComEventoNoCalendario = new Set(eventosCalendario
            .map(event => String(event.extendedProperties?.private?.dac_inscricao_id || '').trim())
            .filter(Boolean));
        const inicioConsulta = Date.parse(timeMin);
        const fimConsulta = Date.parse(timeMax);
        const bloqueiosOficializadosSemId = agendamentos
            .filter(item => horariosHomologados(item) && item?.id
                && !idsComEventoNoCalendario.has(String(item.id)))
            .flatMap(createOfficializedCalendarBlocks)
            .filter(event => {
                const eventStart = Date.parse(event.start);
                const eventEnd = Date.parse(event.end);
                return Number.isFinite(eventStart) && Number.isFinite(eventEnd)
                    && eventEnd > inicioConsulta && eventStart < fimConsulta;
            });
        const ocupados = [
            ...responses.flatMap(({ calendarId, response }) => (response.data.items || []).map(event => {
            return {
                start: event.start.dateTime || event.start.date,
                end: event.end.dateTime || event.end.date,
                summary: event.summary,
                description: event.description || '',
                local: calendarId === CALENDAR_IDS.igrejinha ? 'igrejinha' : 'teatro',
                source: classifyCalendarEventSource(event, officializedRegistrationIds, SERVICE_ACCOUNT_EMAIL)
            };
            })),
            ...bloqueiosOficializadosSemId
        ].sort((a, b) => String(a.start).localeCompare(String(b.start)));
        res.json(ocupados);
    } catch (error) {
        res.status(500).json({ error: 'Erro ao consultar calendário' });
    }
});

// Função para obter a lista de exclusão (Blacklist)
const getBlacklist = async () => {
    if (!redis) return [];
    try {
        const blacklist = await redis.get('agendamentos_blacklist');
        return parseRedisValue(blacklist) || [];
    } catch (error) {
        console.warn('⚠️ Erro ao obter Blacklist:', error.message);
        return [];
    }
};

// Função para adicionar um ID à Blacklist
const addToBlacklist = async (id) => {
    if (!redis) return false;
    try {
        const blacklist = await getBlacklist();
        if (!blacklist.includes(id)) {
            blacklist.push(id);
            await redis.set('agendamentos_blacklist', blacklist);
            console.log(`✅ [Blacklist] ID ${id} adicionado à lista de exclusão`);
        }
        return true;
    } catch (error) {
        console.error('❌ Erro ao adicionar à Blacklist:', error.message);
        return false;
    }
};

// Função para limpar a Blacklist
const clearBlacklist = async () => {
    if (!redis) return false;
    try {
        await redis.del('agendamentos_blacklist');
        console.log('✅ [Blacklist] Limpa com sucesso');
        return true;
    } catch (error) {
        console.error('❌ Erro ao limpar Blacklist:', error.message);
        return false;
    }
};

async function getArchiveRecords() {
    if (!redis) return [];
    const values = parseRedisValue(await redis.get(INSCRICOES_ARQUIVADAS_KEY));
    return Array.isArray(values) ? values : [];
}

function obterCalendarIdInscricao(inscricao) {
    const calendarId = String(inscricao?.calendarId || '').trim();
    const knownIds = Object.values(CALENDAR_IDS);
    if (knownIds.includes(calendarId)) return calendarId;
    const local = String(inscricao?.local || '').toLowerCase();
    if (CALENDAR_IDS[local]) return CALENDAR_IDS[local];
    const localNome = String(inscricao?.localNome || '').toLowerCase();
    if (localNome.includes('igrej')) return CALENDAR_IDS.igrejinha;
    if (localNome.includes('teatro')) return CALENDAR_IDS.teatro;
    return '';
}

async function listarEventosCalendarioParaArquivo(calendarId, agora) {
    const eventos = [];
    let pageToken;
    let pages = 0;
    do {
        const response = await calendar.events.list({
            auth: googleAuthClient,
            calendarId,
            timeMin: '2000-01-01T00:00:00.000Z',
            timeMax: new Date(agora.getFullYear() + 3, 11, 31).toISOString(),
            singleEvents: true,
            orderBy: 'startTime',
            maxResults: 2500,
            ...(pageToken ? { pageToken } : {})
        });
        eventos.push(...(response.data.items || []));
        pageToken = response.data.nextPageToken;
        pages++;
        if (pageToken && pages >= 10) {
            throw new Error('O calendário excedeu o limite seguro de paginação para o arquivo.');
        }
    } while (pageToken);
    return eventos;
}

async function carregarInscricoesFormsLegadasParaArquivo(inscricoesRedis, eventosPorCalendario) {
    try {
        if (!googleAuthClient) await initGoogleAuth();
        await getConfigs('prévia de arquivamento de inscrições legadas');
        if (!googleAuthClient || !SPREADSHEET_ID) {
            return {
                inscricoes: [],
                aviso: 'Não foi possível consultar inscrições antigas do Google Forms nesta prévia.'
            };
        }

        let resposta;
        try {
            resposta = await sheets.spreadsheets.values.get({
                auth: googleAuthClient,
                spreadsheetId: SPREADSHEET_ID,
                range: 'Respostas ao formulário 1!A:ZZ'
            });
        } catch {
            const metadata = await sheets.spreadsheets.get({
                auth: googleAuthClient,
                spreadsheetId: SPREADSHEET_ID
            });
            const nomeAba = metadata.data?.sheets?.[0]?.properties?.title;
            if (!nomeAba) throw new Error('A planilha não possui uma aba de respostas.');
            resposta = await sheets.spreadsheets.values.get({
                auth: googleAuthClient,
                spreadsheetId: SPREADSHEET_ID,
                range: `'${nomeAba}'!A:ZZ`
            });
        }

        const rows = resposta.data.values || [];
        const headers = (rows[0] || []).map(header => String(header || '').toLowerCase());
        const valores = rows.slice(1);
        const findIndices = keywords => headers.reduce((indices, header, index) => {
            if (keywords.some(keyword => header.includes(keyword))) indices.push(index);
            return indices;
        }, []);
        const emailIndices = findIndices(['endereço de e-mail', 'e-mail', 'email', 'e mail']);
        const phoneIndices = findIndices(['telefone', 'celular', 'contato', 'phone', 'whatsapp', 'mobile']);
        const eventIndex = headers.findIndex(header =>
            header.includes('nome do evento')
            || header.includes('título do projeto')
            || header.includes('event name')
            || header.includes('project title')
        );
        const nameIndex = headers.findIndex(header =>
            (header.includes('nome completo') && !header.includes('representante'))
            || header.includes('full name')
        );
        if (eventIndex < 0) {
            return {
                inscricoes: [],
                aviso: 'A planilha de inscrições antigas não contém uma coluna de nome do evento.'
            };
        }

        const linhasUsadas = new Set();
        for (const inscricao of [...inscricoesRedis].reverse()) {
            if (inscricao?.inscricaoTeste === true || ehRascunhoUnificado(inscricao)) continue;
            const emailInscricao = String(inscricao?.email || '').trim().toLowerCase();
            const telefoneInscricao = String(inscricao?.telefone || '').replace(/\D/g, '');
            for (let index = valores.length - 1; index >= 0; index--) {
                if (linhasUsadas.has(index)) continue;
                const linha = valores[index] || [];
                const emails = emailIndices.map(coluna => String(linha[coluna] || '').trim().toLowerCase());
                const telefones = phoneIndices.map(coluna => String(linha[coluna] || '').replace(/\D/g, ''));
                const correspondeEmail = emailInscricao && emails.includes(emailInscricao);
                const correspondeTelefone = telefoneInscricao.length >= 8
                    && telefones.some(telefone => telefone && telefone.includes(telefoneInscricao));
                if (correspondeEmail || correspondeTelefone) {
                    linhasUsadas.add(index);
                    break;
                }
            }
        }

        const eventosLegados = [];
        const eventosSemOrigemConfirmada = [];
        for (const [calendarId, eventos] of eventosPorCalendario.entries()) {
            for (const evento of eventos) {
                const props = evento?.extendedProperties?.private || {};
                const nomeEvento = extrairNomeEventoCalendario(evento?.summary);
                if (!nomeEvento || props.dac_inscricao_id) continue;
                const item = {
                    evento,
                    calendarId,
                    nomeNormalizado: normalizarTituloArquivo(nomeEvento)
                };
                if (isTrustedLegacyCalendarEvent(evento, SERVICE_ACCOUNT_EMAIL)) {
                    eventosLegados.push(item);
                } else if (!props.dac_source) {
                    eventosSemOrigemConfirmada.push(item);
                }
            }
        }

        const formularios = valores.map((linha, index) => {
            if (linhasUsadas.has(index)) return null;
            const evento = String(linha[eventIndex] || '').trim();
            if (!evento) return null;
            const email = String(emailIndices.length ? linha[emailIndices[0]] || '' : '').trim().toLowerCase();
            const nome = String(nameIndex >= 0 ? linha[nameIndex] || '' : '').trim();
            const legacyId = `forms_${email || 'noemail'}_${evento.toLowerCase()}`.replace(/\s+/g, '_');
            const tituloNormalizado = normalizarTituloArquivo(evento);
            const candidatos = eventosLegados.filter(item => item.nomeNormalizado === tituloNormalizado);
            const candidatosPorEmail = email
                ? candidatos.filter(item => String(item.evento.description || '').toLowerCase().includes(email))
                : [];
            const repeticoesMesmoTitulo = valores.reduce((total, outraLinha, outraIndex) =>
                total + (!linhasUsadas.has(outraIndex)
                    && normalizarTituloArquivo(outraLinha[eventIndex]) === tituloNormalizado ? 1 : 0), 0);
            const repeticoesMesmoEmailETitulo = valores.reduce((total, outraLinha, outraIndex) => {
                if (linhasUsadas.has(outraIndex)
                    || normalizarTituloArquivo(outraLinha[eventIndex]) !== tituloNormalizado
                    || !email) return total;
                const outroEmail = String(emailIndices.length ? outraLinha[emailIndices[0]] || '' : '')
                    .trim().toLowerCase();
                return total + (outroEmail === email ? 1 : 0);
            }, 0);

            let bloqueio = '';
            let eventosCorrespondentes = candidatosPorEmail.length ? candidatosPorEmail : candidatos;
            const candidatoSemOrigem = eventosSemOrigemConfirmada.some(
                item => item.nomeNormalizado === tituloNormalizado
            );
            if (candidatosPorEmail.length && repeticoesMesmoEmailETitulo > 1) {
                bloqueio = 'Há mais de uma resposta do mesmo e-mail para este evento; o vínculo com o calendário é ambíguo.';
            } else if (!candidatosPorEmail.length && repeticoesMesmoTitulo > 1) {
                bloqueio = 'Há respostas repetidas para este evento sem um e-mail identificável no calendário.';
            } else if (!eventosCorrespondentes.length) {
                bloqueio = candidatoSemOrigem
                    ? 'Foi encontrado um evento com este título, mas sem identificação confiável de origem do sistema.'
                    : 'Não foi encontrado evento do sistema com o mesmo título no calendário.';
            } else if (new Set(eventosCorrespondentes.map(item => item.calendarId)).size !== 1) {
                bloqueio = 'O título foi encontrado em mais de um calendário; o local não pôde ser confirmado.';
            }

            const calendarId = !bloqueio ? eventosCorrespondentes[0].calendarId : '';
            const eventosEtapa = !bloqueio
                ? [...new Map(eventosCorrespondentes.map(item => [item.evento.id, item])).values()]
                    .map(item => {
                        const inicio = item.evento.start?.dateTime || '';
                        const fim = item.evento.end?.dateTime || '';
                        if (!inicio.includes('T') || !fim.includes('T')) return null;
                        const horarioInicio = inicio.split('T')[1].slice(0, 5);
                        const horarioFim = fim.split('T')[1].slice(0, 5);
                        if (!horarioInicio || !horarioFim) return null;
                        return {
                            data: inicio.slice(0, 10),
                            horario: `${horarioInicio} às ${horarioFim}`,
                            _archiveEventSummary: item.evento.summary
                        };
                    }).filter(Boolean)
                : [];
            if (!bloqueio && eventosEtapa.length !== eventosCorrespondentes.length) {
                bloqueio = 'O calendário não informa data e horário completos para todas as etapas.';
            }

            return {
                id: `${legacyId}_${index}`,
                legacyId,
                nome: nome || 'Inscrição Forms',
                email: email || 'N/A',
                telefone: String(phoneIndices.length ? linha[phoneIndices[0]] || '' : '').trim(),
                evento,
                timestamp: String(linha[0] || ''),
                local: calendarId === CALENDAR_IDS.igrejinha ? 'igrejinha' : 'teatro',
                localNome: calendarId === CALENDAR_IDS.igrejinha ? 'Igrejinha da UFSC' : 'Teatro Carmen Fossari',
                calendarId,
                calendarSynced: !bloqueio && eventosEtapa.length > 0,
                etapas: { evento: eventosEtapa },
                isLegada: true,
                _archiveBlockedReason: bloqueio
            };
        }).filter(Boolean);

        return { inscricoes: formularios, aviso: '' };
    } catch (error) {
        console.warn('⚠️ [Arquivo] Não foi possível consultar inscrições antigas do Google Forms:', error.message);
        return {
            inscricoes: [],
            aviso: 'Não foi possível consultar inscrições antigas do Google Forms nesta prévia.'
        };
    }
}

function mapearEventosLegadosSemAmbiguidade(inscricoes, eventosPorCalendario) {
    const proprietariosPorEtapa = new Map();
    for (const inscricao of inscricoes) {
        if (!inscricao?.id || inscricao.calendarSynced !== true || inscricao._archiveBlockedReason) continue;
        const calendarId = obterCalendarIdInscricao(inscricao);
        if (!calendarId) continue;
        for (const etapa of etapasEsperadasArquivo(inscricao)) {
            const chaveEtapa = chaveEtapaEsperada(etapa);
            if (!chaveEtapa) continue;
            const chave = `${calendarId}|${chaveEtapa}`;
            if (!proprietariosPorEtapa.has(chave)) proprietariosPorEtapa.set(chave, new Set());
            proprietariosPorEtapa.get(chave).add(String(inscricao.id));
        }
    }

    const permitidosPorInscricao = new Map();
    for (const [calendarId, eventos] of eventosPorCalendario.entries()) {
        for (const evento of eventos) {
            if (!isTrustedLegacyCalendarEvent(evento, SERVICE_ACCOUNT_EMAIL) || !evento.id) continue;
            const proprietarios = proprietariosPorEtapa.get(
                `${calendarId}|${chaveEventoCalendarioParaArquivo(evento)}`
            );
            if (proprietarios?.size !== 1) continue;
            const [id] = proprietarios;
            if (!permitidosPorInscricao.has(id)) permitidosPorInscricao.set(id, new Set());
            permitidosPorInscricao.get(id).add(String(evento.id));
        }
    }
    return permitidosPorInscricao;
}

function chaveEventoCalendarioParaArquivo(evento) {
    return chaveEventoCalendario(evento);
}

async function criarPreviaArquivamento(agora = new Date()) {
    if (!redis) throw new Error('Armazenamento das inscrições indisponível.');
    if (!googleAuthClient) await initGoogleAuth();
    if (!googleAuthClient) throw new Error('Autenticação do Google Calendar indisponível.');

    const [inscricoesRedis, arquivadas] = await Promise.all([getAgendamentos(), getArchiveRecords()]);
    const idsJaArquivados = new Set(arquivadas
        .filter(item => item?.archiveStatus === 'archived')
        .flatMap(item => [item.id, item.legacyId].filter(Boolean).map(String)));
    const calendarIds = [...new Set([
        ...Object.values(CALENDAR_IDS),
        ...inscricoesRedis.map(obterCalendarIdInscricao)
    ].filter(Boolean))];
    const eventosPorCalendario = new Map();
    await Promise.all(calendarIds.map(async calendarId => {
        eventosPorCalendario.set(calendarId, await listarEventosCalendarioParaArquivo(calendarId, agora));
    }));
    const formsResult = await carregarInscricoesFormsLegadasParaArquivo(inscricoesRedis, eventosPorCalendario);
    const inscricoes = [...inscricoesRedis, ...formsResult.inscricoes];
    const eventosLegadosPermitidos = mapearEventosLegadosSemAmbiguidade(inscricoes, eventosPorCalendario);

    const elegiveis = [];
    const bloqueadas = [];
    let nextCheckAt = null;
    for (const inscricao of inscricoes) {
        const id = String(inscricao?.id || '');
        if (!id || idsJaArquivados.has(id) || idsJaArquivados.has(String(inscricao?.legacyId || ''))) continue;
        const calendarId = obterCalendarIdInscricao(inscricao);
        const completa = inscricao.calendarSynced === true
            || inscricao.inscricaoTesteConcluida === true
            || inscricao.isLegada === true;
        const adicionarBloqueada = motivo => {
            if (!completa) return;
            bloqueadas.push(criarResumoBloqueioArquivo(inscricao, motivo));
        };
        if (!calendarId) {
            adicionarBloqueada('Não foi possível identificar o calendário/local desta inscrição.');
            continue;
        }
        const prova = avaliarElegibilidadeArquivo(
            inscricao,
            eventosPorCalendario.get(calendarId) || [],
            agora,
            { legacyEventIds: eventosLegadosPermitidos.get(id) || new Set() }
        );
        const nextCheckTimestamp = Date.parse(prova.nextCheckAt || '');
        if (Number.isFinite(nextCheckTimestamp) && nextCheckTimestamp > agora.getTime()
            && (!nextCheckAt || nextCheckTimestamp < Date.parse(nextCheckAt))) {
            nextCheckAt = new Date(nextCheckTimestamp).toISOString();
        }
        if (!prova.elegivel) {
            adicionarBloqueada(prova.motivo);
            continue;
        }

        const documentos = Array.isArray(inscricao.documentos) ? inscricao.documentos : [];
        const termoPdfValido = Boolean(
            inscricao.termoPdf?.blobUrl
            && String(inscricao.termoPdf.pathname || '').startsWith('termos/assinados/')
        );

        const candidato = {
            id,
            legacyId: String(inscricao.legacyId || ''),
            applicantName: String(inscricao.nome || ''),
            eventName: String(inscricao.evento || ''),
            venue: String(inscricao.localNome || inscricao.local || ''),
            lastEventEnd: prova.ultimoEventoEm,
            calendarId,
            documentCount: documentos.length,
            documentBytes: documentos.reduce((total, documento) => total + (Number(documento?.tamanho) || 0), 0),
            termPdfAvailable: termoPdfValido,
            _source: inscricao,
            _proof: prova,
            _documents: documentos
        };
        elegiveis.push(candidato);
    }

    return {
        checkedAt: agora.toISOString(),
        nextCheckAt,
        scannedCount: inscricoes.length,
        eligible: elegiveis,
        blocked: bloqueadas.slice(0, 100),
        blockedCount: bloqueadas.length,
        sources: {
            redis: inscricoesRedis.length,
            forms: formsResult.inscricoes.length
        },
        warnings: formsResult.aviso ? [formsResult.aviso] : []
    };
}

function registroArquivadoPublico(registro) {
    const { termoPdf, ...publico } = registro;
    return {
        ...publico,
        termPdfAvailable: Boolean(termoPdf?.blobUrl),
        termPdfName: termoPdf?.fileName || null
    };
}

async function atualizarInscricoesArquivadas(registros) {
    if (!redis) throw new Error('Armazenamento de arquivos indisponível.');
    await redis.set(INSCRICOES_ARQUIVADAS_KEY, registros);
}

function blobNaoEncontrado(error) {
    const status = Number(
        error?.status
        || error?.statusCode
        || error?.response?.status
        || error?.cause?.status
        || error?.cause?.statusCode
        || 0
    );
    return status === 404 || /\bnot found\b|does not exist/i.test(String(error?.message || ''));
}

async function excluirBlobArquivado(url) {
    try {
        await deleteBlob(url, blobOptions());
        return true;
    } catch (error) {
        if (blobNaoEncontrado(error)) return true;
        try {
            await headBlob(url, blobOptions());
            return false;
        } catch (headError) {
            return blobNaoEncontrado(headError);
        }
    }
}

async function limparUploadsBlobInscricao(id, quantidadeEsperada = 0) {
    const idNormalizado = String(id || '');
    const inscricao = (await getAgendamentos())
        .find(item => String(item.id) === idNormalizado);
    if (!inscricao) {
        return {
            status: 'source_missing',
            deleted: 0,
            pending: Math.max(Number(quantidadeEsperada) || 0, 1),
            unmanaged: 0
        };
    }

    const documentos = Array.isArray(inscricao.documentos) ? inscricao.documentos : [];
    const documentosBlob = documentos
        .map(documento => ({ documento, url: obterBlobUrlUploadInscricao(documento, idNormalizado) }))
        .filter(item => item.url);
    const urls = [...new Set(documentosBlob.map(item => item.url))];
    const unmanaged = documentos.length - documentosBlob.length;
    if (!urls.length) {
        return { status: 'complete', deleted: 0, pending: 0, unmanaged };
    }
    if (!blobStorageReady) {
        return { status: 'pending', deleted: 0, pending: urls.length, unmanaged };
    }

    const deletedUrls = new Set();
    let failed = 0;
    for (let index = 0; index < urls.length; index += 5) {
        const lote = urls.slice(index, index + 5);
        const resultados = await Promise.all(lote.map(async url => {
            try {
                return { url, deleted: await excluirBlobArquivado(url) };
            } catch (error) {
                console.warn(`⚠️ [Arquivo] Não foi possível limpar anexos Blob da inscrição ${idNormalizado}:`, error.message);
                return { url, deleted: false };
            }
        }));
        for (const resultado of resultados) {
            if (resultado.deleted) deletedUrls.add(resultado.url);
            else failed++;
        }
    }

    if (deletedUrls.size) {
        const atualizada = (await getAgendamentos())
            .find(item => String(item.id) === idNormalizado);
        if (!atualizada) {
            return {
                status: 'source_missing',
                deleted: deletedUrls.size,
                pending: Math.max(urls.length - deletedUrls.size, 1),
                unmanaged
            };
        }
        const documentosAtuais = Array.isArray(atualizada.documentos) ? atualizada.documentos : [];
        const documentosRestantes = filtrarUploadsBlobExcluidos(documentosAtuais, idNormalizado, deletedUrls);
        const atualizado = await updateAgendamento(idNormalizado, { documentos: documentosRestantes });
        if (!atualizado) {
            console.warn(`⚠️ [Arquivo] Anexos removidos, mas não foi possível limpar as referências da inscrição ${idNormalizado}.`);
            return { status: 'pending', deleted: deletedUrls.size, pending: urls.length, unmanaged };
        }
    }

    return {
        status: failed ? 'pending' : 'complete',
        deleted: deletedUrls.size,
        pending: failed,
        unmanaged
    };
}

async function processarLimpezaUploadsArquivados(arquivadas) {
    const pendentes = arquivadas.filter(registro => {
        const total = Number(registro?.uploadedFileCount ?? registro?.preservedFileCount) || 0;
        return registro?.archiveStatus === 'archived'
            && total > 0
            && !['complete', 'blocked'].includes(registro?.attachmentsCleanupStatus);
    });
    const resumo = { processed: 0, deleted: 0, pending: 0, blocked: 0, unmanaged: 0, metadataSaveFailed: false };

    for (const registro of pendentes) {
        let limpeza;
        try {
            limpeza = await limparUploadsBlobInscricao(
                registro.id,
                Number(registro.uploadedFileCount ?? registro.preservedFileCount) || 0
            );
        } catch (error) {
            limpeza = {
                status: 'pending',
                deleted: 0,
                pending: Number(registro.uploadedFileCount ?? registro.preservedFileCount) || 1,
                unmanaged: 0
            };
            console.warn(`⚠️ [Arquivo] Falha na limpeza dos anexos da inscrição ${registro.id}:`, error.message);
        }

        const status = limpeza.status === 'source_missing' ? 'blocked' : limpeza.status;
        const index = arquivadas.findIndex(item =>
            String(item.id) === String(registro.id)
            || (registro.legacyId && String(item.legacyId || '') === String(registro.legacyId))
        );
        if (index >= 0) {
            const registroAtual = arquivadas[index];
            const { preservedFileCount, preservedFileBytes, ...registroSemCamposLegados } = registroAtual;
            arquivadas[index] = {
                ...registroSemCamposLegados,
                uploadedFileCount: Number(registroSemCamposLegados.uploadedFileCount ?? preservedFileCount) || 0,
                uploadedFileBytes: Number(registroSemCamposLegados.uploadedFileBytes ?? preservedFileBytes) || 0,
                attachmentsCleanupStatus: status,
                attachmentsCleanupAt: new Date().toISOString(),
                attachmentsDeletedFileCount: limpeza.deleted,
                attachmentsCleanupPendingCount: limpeza.pending,
                attachmentsCleanupUnmanagedCount: limpeza.unmanaged
            };
        }
        resumo.processed++;
        resumo.deleted += limpeza.deleted;
        resumo.unmanaged += limpeza.unmanaged;
        if (status === 'blocked') resumo.blocked += limpeza.pending;
        else resumo.pending += limpeza.pending;
    }

    if (pendentes.length) {
        try {
            await atualizarInscricoesArquivadas(arquivadas);
        } catch (error) {
            resumo.metadataSaveFailed = true;
            console.error('❌ [Arquivo] Não foi possível salvar o resultado da limpeza dos anexos:', error.message);
        }
    }
    return resumo;
}

async function executarArquivamento(idsSolicitados = null, limite = Infinity) {
    if (!redis) throw new Error('Armazenamento das inscrições indisponível.');
    const lockToken = randomUUID();
    const locked = await redis.set(ARQUIVAMENTO_LOCK_KEY, lockToken, { nx: true, ex: 180 });
    if (!locked) {
        const error = new Error('Outro processo de arquivamento já está em andamento.');
        error.statusCode = 409;
        throw error;
    }

    try {
        const previa = await criarPreviaArquivamento();
        const idsSet = idsSolicitados === null ? null : new Set(idsSolicitados.map(String));
        const permitidos = idsSet === null
            ? previa.eligible.slice(0, limite)
            : previa.eligible.filter(item => idsSet.has(item.id));
        const naoElegiveis = idsSet === null
            ? []
            : [...idsSet].filter(id => !permitidos.some(item => item.id === id));
        let arquivadas = await getArchiveRecords();
        const resultados = [];

        for (const candidato of permitidos) {
            const inscricao = candidato._source;
            const registroBase = criarRegistroArquivado(inscricao, candidato._proof, new Date());
            const documentos = candidato._documents.map(documento => ({
                fileName: String(documento.nome || 'documento'),
                size: Number(documento.tamanho) || 0
            }));
            const documentosBlob = candidato._documents.filter(documento =>
                obterBlobUrlUploadInscricao(documento, candidato.id)
            );
            const concluido = {
                ...registroBase,
                archiveStatus: 'archived',
                uploadedFileCount: documentos.length,
                uploadedFileBytes: documentos.reduce((total, item) => total + item.size, 0),
                attachmentsCleanupStatus: documentosBlob.length ? 'pending' : 'complete',
                attachmentsCleanupUnmanagedCount: documentos.length - documentosBlob.length
            };
            const idxExistente = arquivadas.findIndex(item =>
                String(item.id) === candidato.id
                || (candidato.legacyId && String(item.legacyId || '') === candidato.legacyId)
            );
            if (idxExistente >= 0) arquivadas[idxExistente] = concluido;
            else arquivadas.push(concluido);
            resultados.push({ id: candidato.id, archived: true, uploadedFileCount: documentos.length });
        }
        if (resultados.length) await atualizarInscricoesArquivadas(arquivadas);
        const limpezaUploads = await processarLimpezaUploadsArquivados(arquivadas);
        for (const resultado of resultados) {
            const registro = arquivadas.find(item => String(item.id) === String(resultado.id));
            resultado.attachmentsCleanupStatus = registro?.attachmentsCleanupStatus || 'complete';
            resultado.attachmentsDeletedFileCount = registro?.attachmentsDeletedFileCount || 0;
            resultado.attachmentsCleanupPendingCount = registro?.attachmentsCleanupPendingCount || 0;
        }

        return {
            success: naoElegiveis.length === 0 && resultados.every(item => item.archived),
            processed: resultados.length,
            archived: resultados.filter(item => item.archived).length,
            failed: resultados.filter(item => !item.archived).length,
            rejectedIds: naoElegiveis,
            results: resultados,
            attachmentsCleanup: limpezaUploads,
            nextCheckAt: previa.nextCheckAt,
            blocked: previa.blocked,
            blockedCount: previa.blockedCount
        };
    } finally {
        const lockAtual = await redis.get(ARQUIVAMENTO_LOCK_KEY).catch(() => null);
        if (String(lockAtual || '') === lockToken) {
            await redis.del(ARQUIVAMENTO_LOCK_KEY).catch(() => null);
        }
    }
}

const BREVO_DEFAULT_SENDER = 'agendac.ufsc@gmail.com';
const BREVO_SENDER_NAME = 'DAC - UFSC';
const BREVO_REPLY_TO = 'pautas.dac@contato.ufsc.br';
const BREVO_REQUEST_TIMEOUT_MS = 15000;

function limparConfiguracaoBrevo(valor) {
    return String(valor || '').replace(/^["']|["']$/g, '').trim();
}

function obterRemetenteBrevo() {
    // Todos os fluxos devem usar o mesmo remetente validado no Brevo.
    // ADMIN_EMAIL é destinatário administrativo, não remetente de fallback.
    return limparConfiguracaoBrevo(process.env.SENDER_EMAIL) || BREVO_DEFAULT_SENDER;
}

function obterOrigemPublicaTermo(req, origemInformada) {
    const origemConfigurada = limparConfiguracaoBrevo(
        process.env.PUBLIC_APP_URL || process.env.REPLIT_APP_URL
    ).replace(/\/+$/, '');
    if (origemConfigurada) {
        try {
            const url = new URL(origemConfigurada);
            if (url.protocol !== 'https:') return '';
            return url.origin;
        } catch {
            return '';
        }
    }

    const protocolo = 'https';
    const host = String(req.get('host') || '').trim();
    const origemRequisicao = host ? `${protocolo}://${host}` : String(origemInformada || '').trim();
    try {
        const url = new URL(origemRequisicao);
        const hostname = url.hostname.toLowerCase();
        if (
            hostname === 'localhost' ||
            hostname === '127.0.0.1' ||
            hostname === '0.0.0.0' ||
            hostname.endsWith('.replit.dev')
        ) {
            return '';
        }
        return url.origin;
    } catch {
        return '';
    }
}

function obterOrigemPublicaApp() {
    const candidatas = [
        process.env.PUBLIC_APP_URL,
        process.env.VERCEL_PROJECT_PRODUCTION_URL,
        process.env.REPLIT_APP_URL
    ];
    for (const candidata of candidatas) {
        const valor = limparConfiguracaoBrevo(candidata).replace(/\/+$/, '');
        if (!valor) continue;
        try {
            const url = new URL(valor.includes('://') ? valor : `https://${valor}`);
            if (url.protocol === 'https:' && !url.username && !url.password) return url.origin;
        } catch {
            // Tenta a próxima origem configurada; nunca usa o Host do pedido.
        }
    }
    return 'https://agendamentodac.vercel.app';
}

function criarLinkEnvioMateriaisDivulgacao(id) {
    const idNormalizado = normalizarIdInscricao(id);
    const token = criarTokenMateriaisDivulgacao(blobReadWriteToken, idNormalizado);
    if (!blobStorageReady || !idNormalizado || !token) return '';
    const url = new URL('/envio-divulgacao.html', obterOrigemPublicaApp());
    url.hash = new URLSearchParams({ id: idNormalizado, token }).toString();
    return url.toString();
}

const sendEmail = async (to, subject, htmlContent, attachments = []) => {
    const apiKey = limparConfiguracaoBrevo(process.env.BREVO_API_KEY);
    if (!apiKey) return null;
    const senderEmail = obterRemetenteBrevo();
    const data = {
        sender: { "name": BREVO_SENDER_NAME, "email": senderEmail },
        to: Array.isArray(to) ? to.map(email => ({ "email": email })) : [{ "email": to }],
        replyTo: { "email": BREVO_REPLY_TO, "name": BREVO_SENDER_NAME },
        subject: subject,
        htmlContent: htmlContent,
        ...(Array.isArray(attachments) && attachments.length ? { attachment: attachments } : {})
    };
    try {
        const response = await axios.post('https://api.brevo.com/v3/smtp/email', data, {
            timeout: BREVO_REQUEST_TIMEOUT_MS,
            headers: { 'api-key': apiKey, 'Content-Type': 'application/json' }
        });
        console.log(`✅ [Brevo] E-mail aceito para envio: ${response.data?.messageId || 'messageId não informado'}`);
        return response.data;
    } catch (error) {
        console.error('❌ [Brevo] Falha ao enviar e-mail:', error.response?.data || error.message);
        return null;
    }
};

const AVALIADOR_SENHA_ALFABETO = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
function gerarSenhaAvaliador() {
    let senha = '';
    for (let i = 0; i < 6; i++) senha += AVALIADOR_SENHA_ALFABETO[randomInt(AVALIADOR_SENHA_ALFABETO.length)];
    return senha;
}
const escapeHtml = (value) => String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');

const REGISTRO_ATIVIDADES_ENVIADO_PREFIX = 'registro_atividades_link_enviado:';
const ATIVIDADES_CONFIRMACAO_DAC_EMAIL = 'pautas.dac@contato.ufsc.br';
const DIVULGACAO_DAC_EMAIL = 'pautas.dac@contato.ufsc.br';
const ATIVIDADES_ATRASO_INICIAL_MS = 10 * 60 * 1000;
const ATIVIDADES_INTERVALO_REENVIO_MS = 10 * 60 * 1000;
const ATIVIDADES_MAX_TENTATIVAS = 3;
const ATIVIDADES_GOOGLE_TIMEOUT_MS = 10000;
const ATIVIDADES_LEGADAS_TIMEOUT_MS = 12000;
// Se o envio ocorrer no dia 17, seis dias corridos resultam no prazo do dia 23.
const ATIVIDADES_PRAZO_DIAS_CORRIDOS = 6;

// Fluxo manual/legado do avião roxo. Mantido para emergência, mas desligado
// para impedir que o proponente receba um segundo e-mail além do envio automático.
// Palavra-chave de reativação: REATIVAR_AVIAO_ROXO_ATIVIDADES
const ENVIO_MANUAL_LEGADO_ATIVIDADES_HABILITADO = true;

function executarComPrazo(operacao, prazoMs, descricao) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            reject(new Error(`${descricao} excedeu o prazo de ${prazoMs} ms.`));
        }, prazoMs);

        Promise.resolve()
            .then(operacao)
            .then(resultado => {
                clearTimeout(timer);
                resolve(resultado);
            })
            .catch(error => {
                clearTimeout(timer);
                reject(error);
            });
    });
}

function adicionarDiasUteisServidor(dataInicial, quantidade) {
    const data = new Date(dataInicial);
    let adicionados = 0;
    while (adicionados < quantidade) {
        data.setDate(data.getDate() + 1);
        const dia = data.getDay();
        if (dia !== 0 && dia !== 6) adicionados++;
    }
    return data;
}

function adicionarDiasCorridosServidor(dataInicial, quantidade) {
    const data = new Date(dataInicial);
    data.setDate(data.getDate() + quantidade);
    return data;
}

function formatarDataBrasileiraServidor(data) {
    return new Intl.DateTimeFormat('pt-BR', {
        timeZone: 'America/Sao_Paulo',
        day: '2-digit',
        month: '2-digit',
        year: 'numeric'
    }).format(data);
}

function obterEventosCronograma(agendamento) {
    const eventosRegistrados = Array.isArray(agendamento?.etapas?.evento)
        ? agendamento.etapas.evento
        : agendamento?.etapas?.evento
            ? [agendamento.etapas.evento]
            : [];
    const eventosLegados = Array.isArray(agendamento?.calendarDates)
        ? agendamento.calendarDates
        : [];
    return [...eventosRegistrados, ...eventosLegados].map(item => {
        const data = String(item?.data || '');
        const horario = String(item?.horario || '');
        const dataMatch = data.match(/^(\d{4})-(\d{2})-(\d{2})$/) || data.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
        const horaMatch = horario.match(/(\d{1,2}:\d{2})\s*(?:às|a|-)\s*(\d{1,2}:\d{2})/i);
        if (!dataMatch || !horaMatch) return null;
        const ano = dataMatch[1].length === 4 ? dataMatch[1] : dataMatch[3];
        const mes = dataMatch[2];
        const dia = dataMatch[1].length === 4 ? dataMatch[3] : dataMatch[1];
        const inicio = horaMatch[1];
        const fim = horaMatch[2];
        const inicioDate = new Date(ano + '-' + mes + '-' + dia + 'T' + inicio + ':00-03:00');
        const fimDate = new Date(ano + '-' + mes + '-' + dia + 'T' + fim + ':00-03:00');
        if (Number.isNaN(inicioDate.getTime()) || Number.isNaN(fimDate.getTime())) return null;
        return { inicioDate, fimDate, data, horario };
    }).filter(Boolean);
}

function obterFimDoUltimoEvento(agendamento) {
    return obterEventosCronograma(agendamento).sort((a, b) => a.fimDate - b.fimDate).at(-1) || null;
}

function obterInicioDoPrimeiroEvento(agendamento) {
    return obterEventosCronograma(agendamento).sort((a, b) => a.inicioDate - b.inicioDate).at(0) || null;
}

function ehRascunhoUnificado(agendamento) {
    return agendamento?.inscricaoTeste === true && agendamento?.inscricaoTesteConcluida !== true;
}

function textoPreenchido(valor) {
    return typeof valor === 'string' ? valor.trim().length > 0 : Boolean(valor);
}

function listaPreenchida(valor) {
    return Array.isArray(valor) && valor.some(item => textoPreenchido(item));
}

function cronogramaValido(etapas) {
    if (!etapas || typeof etapas !== 'object') return false;
    const evento = Array.isArray(etapas.evento) ? etapas.evento : [etapas.evento];
    if (!evento.some(item => item?.data && item?.horario)) return false;

    return Object.values(etapas).every(valor => {
        const itens = Array.isArray(valor) ? valor : [valor];
        return itens.length > 0 && itens.every(item =>
            item && /^\d{4}-\d{2}-\d{2}$/.test(String(item.data || '')) &&
            /^\d{1,2}:\d{2}\s+às\s+\d{1,2}:\d{2}$/.test(String(item.horario || ''))
        );
    });
}

function possuiDocumento(documentos, campo) {
    return documentos.some(documento =>
        documento?.campo === campo && (documento.blobUrl || documento.pathname)
    );
}

function validarInscricaoUnificadaCompleta(dados, agendamento, documentos) {
    const camposBase = [
        ['nome', dados.nome || agendamento.nome],
        ['e-mail', dados.email || agendamento.email],
        ['telefone', dados.telefone || agendamento.telefone],
        ['nome do evento', dados.evento || agendamento.evento]
    ];
    const ausentes = camposBase.filter(([, valor]) => !textoPreenchido(valor)).map(([nome]) => nome);
    if (!cronogramaValido(dados.etapas || agendamento.etapas)) {
        ausentes.push('pelo menos uma data e horário de Evento');
    }

    const tipo = String(dados.tipoProponente || '').trim();
    if (!['Pessoa Física', 'Pessoa Jurídica'].includes(tipo)) {
        ausentes.push('tipo de proponente');
    } else if (tipo === 'Pessoa Física') {
        [
            ['nome completo da pessoa física', dados.nomePessoaFisica],
            ['CPF', dados.cpfPessoaFisica],
            ['CEP residencial', dados.cepPessoaFisica]
        ].forEach(([nome, valor]) => {
            if (!textoPreenchido(valor)) ausentes.push(nome);
        });
        if (!possuiDocumento(documentos, 'testeCurriculoPessoaFisica')) ausentes.push('currículo');
        if (!possuiDocumento(documentos, 'testeDocumentoPessoaFisica')) ausentes.push('documento oficial da pessoa física');
    } else {
        [
            ['representante legal', dados.representantePessoaJuridica],
            ['razão social', dados.razaoSocialPessoaJuridica],
            ['CNPJ', dados.cnpjPessoaJuridica],
            ['endereço da pessoa jurídica', dados.enderecoPessoaJuridica]
        ].forEach(([nome, valor]) => {
            if (!textoPreenchido(valor)) ausentes.push(nome);
        });
        [
            ['portfólio', 'testePortfolioPessoaJuridica'],
            ['contrato social', 'testeContratoPessoaJuridica'],
            ['documento do representante legal', 'testeDocumentoRepresentantePessoaJuridica'],
            ['documento do CNPJ', 'testeDocumentoCnpjPessoaJuridica']
        ].forEach(([nome, campo]) => {
            if (!possuiDocumento(documentos, campo)) ausentes.push(nome);
        });
    }

    const vinculo = String(dados.vinculoUfsc || '').trim();
    if (!['SIM', 'NÃO'].includes(vinculo)) {
        ausentes.push('resposta sobre vínculo com a UFSC');
    } else if (vinculo === 'SIM') {
        if (!textoPreenchido(dados.descricaoVinculoUfsc)) ausentes.push('descrição do vínculo com a UFSC');
        if (!possuiDocumento(documentos, 'testeComprovanteVinculoUfsc')) ausentes.push('comprovante de vínculo com a UFSC');
    }

    if (!listaPreenchida(dados.areas)) ausentes.push('área/segmento');
    if (!textoPreenchido(dados.finalidade)) ausentes.push('finalidade da atividade');
    if (!textoPreenchido(dados.sinopse)) ausentes.push('sinopse da proposta');
    if (!possuiDocumento(documentos, 'testeFichaTecnicaProposta')) ausentes.push('ficha técnica');
    if (!textoPreenchido(dados.relevancia)) ausentes.push('relevância cultural e impacto social');

    const acessibilidade = String(dados.acessibilidade || '').trim();
    if (!['SIM', 'NÃO'].includes(acessibilidade)) {
        ausentes.push('resposta sobre acessibilidade comunicacional');
    } else if (acessibilidade === 'SIM') {
        if (!listaPreenchida(dados.recursosAcessibilidade)) {
            ausentes.push('recursos de acessibilidade comunicacional');
        }
        if (Array.isArray(dados.recursosAcessibilidade) &&
            dados.recursosAcessibilidade.includes('Outro') &&
            !textoPreenchido(dados.descricaoOutroRecursoAcessibilidade)) {
            ausentes.push('descrição do outro recurso de acessibilidade');
        }
    }

    const gratuidade = String(dados.gratuidade || '').trim();
    if (!['SIM', 'NÃO'].includes(gratuidade)) {
        ausentes.push('resposta sobre gratuidade do evento');
    } else if (gratuidade === 'SIM' && !textoPreenchido(dados.projetoDac)) {
        ausentes.push('projeto do DAC ou produção própria');
    }

    return {
        valido: ausentes.length === 0,
        ausentes
    };
}

async function buscarDatasEventosLegados(agendamento) {
    if (!googleAuthClient || !agendamento?.evento) return [];
    const normalizar = valor => String(valor || '').toLowerCase()
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9\s]/g, '').replace(/\s+/g, ' ').trim();
    const nomeEvento = normalizar(agendamento.evento);
    if (!nomeEvento) return [];

    try {
        const agora = new Date();
        const consultas = await Promise.all(Object.values(CALENDAR_IDS).map(async calendarId => {
            const resposta = await calendar.events.list({
                auth: googleAuthClient,
                calendarId,
                timeMin: new Date(agora.getFullYear() - 1, 0, 1).toISOString(),
                timeMax: new Date(agora.getFullYear() + 3, 11, 31).toISOString(),
                singleEvents: true,
                orderBy: 'startTime',
                maxResults: 2500,
                timeout: ATIVIDADES_GOOGLE_TIMEOUT_MS
            });
            return resposta.data.items || [];
        }));

        return consultas.flat()
            .filter(evento => normalizar(evento.summary).includes(nomeEvento))
            .map(evento => {
                const inicio = evento.start?.dateTime || evento.start?.date || '';
                const fim = evento.end?.dateTime || evento.end?.date || '';
                return {
                    data: inicio.split('T')[0],
                    horario: inicio.includes('T') && fim.includes('T')
                        ? `${inicio.split('T')[1].substring(0, 5)} às ${fim.split('T')[1].substring(0, 5)}`
                        : '',
                    resumo: evento.summary || ''
                };
            });
    } catch (error) {
        console.warn(`⚠️ [Atividades] Falha ao buscar evento legado de ${agendamento.email}:`, error.message);
        return [];
    }
}

let atividadesLegadasCache = { atualizadoEm: 0, inscricoes: [] };

async function buscarInscricoesLegadasParaAtividades() {
    const agora = Date.now();
    if (agora - atividadesLegadasCache.atualizadoEm < 5 * 60 * 1000) {
        return atividadesLegadasCache.inscricoes;
    }
    if (!googleAuthClient) {
        await executarComPrazo(
            () => initGoogleAuth(),
            ATIVIDADES_GOOGLE_TIMEOUT_MS,
            'Autenticação Google para formulários legados'
        );
    }
    await executarComPrazo(
        () => getConfigs('verificação automática de formulários legados'),
        ATIVIDADES_GOOGLE_TIMEOUT_MS,
        'Leitura da configuração para formulários legados'
    );

    try {
        let response;
        try {
            response = await sheets.spreadsheets.values.get({
                auth: googleAuthClient, spreadsheetId: SPREADSHEET_ID,
                range: 'Respostas ao formulário 1!A:ZZ',
                timeout: ATIVIDADES_GOOGLE_TIMEOUT_MS
            });
        } catch {
            const meta = await sheets.spreadsheets.get({
                auth: googleAuthClient,
                spreadsheetId: SPREADSHEET_ID,
                timeout: ATIVIDADES_GOOGLE_TIMEOUT_MS
            });
            const nomeAba = meta.data?.sheets?.[0]?.properties?.title;
            if (!nomeAba) return [];
            response = await sheets.spreadsheets.values.get({
                auth: googleAuthClient, spreadsheetId: SPREADSHEET_ID,
                range: `'${nomeAba}'!A:ZZ`,
                timeout: ATIVIDADES_GOOGLE_TIMEOUT_MS
            });
        }

        const rows = response.data.values || [];
        const headers = (rows[0] || []).map(h => String(h || '').toLowerCase());
        const findIndex = keywords => headers.findIndex(h => keywords.some(k => h.includes(k)));
        const emailIndex = findIndex(['endereço de e-mail', 'e-mail', 'email', 'e mail']);
        const eventIndex = findIndex(['nome do evento', 'título do projeto', 'event name', 'project title']);
        const nameIndex = headers.findIndex(h =>
            (h.includes('nome completo') && !h.includes('representante')) || h.includes('full name')
        );

        if (emailIndex < 0 || eventIndex < 0) return [];
        const inscricoes = rows.slice(1).map((values, index) => {
            const email = String(values[emailIndex] || '').trim();
            const evento = String(values[eventIndex] || '').trim();
            if (!email || !evento) return null;
            const baseId = `forms_${email.toLowerCase()}_${evento.toLowerCase().replace(/\s+/g, '_')}`;
            return {
                id: `${baseId}_${index}`,
                nome: nameIndex >= 0 ? String(values[nameIndex] || '').trim() : 'Inscrição Forms',
                email,
                evento,
                etapas: {},
                isLegada: true
            };
        }).filter(Boolean);

        atividadesLegadasCache = { atualizadoEm: agora, inscricoes };
        return inscricoes;
    } catch (error) {
        console.warn('⚠️ [Atividades] Falha ao carregar inscrições legadas da planilha:', error.message);
        return [];
    }
}

function obterOrigemPublicaAutomatica() {
    const candidatos = [
        process.env.PUBLIC_APP_URL,
        process.env.REPLIT_APP_URL,
        process.env.VERCEL_PROJECT_PRODUCTION_URL
            ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
            : ''
    ];
    for (const candidato of candidatos) {
        const origem = limparConfiguracaoBrevo(candidato).replace(/\/+$/, '');
        if (!origem) continue;
        try {
            const url = new URL(origem);
            const hostname = url.hostname.toLowerCase();
            if (url.protocol !== 'https:'
                || hostname === 'localhost'
                || hostname === '127.0.0.1'
                || hostname === '0.0.0.0'
                || hostname.endsWith('.replit.dev')) {
                continue;
            }
            return url.origin;
        } catch {
            continue;
        }
    }
    return '';
}

function criarHtmlLinkRegistroAtividadesAutomatico({ nome, evento, prazo, link, ultimoEvento }) {
    return `
    <div style="font-family:sans-serif;max-width:650px;margin:auto;border:1px solid #ddd;border-radius:12px;overflow:hidden;color:#333">
        <div style="background:linear-gradient(135deg,#667eea,#764ba2);padding:24px 28px">
            <h2 style="margin:0;color:#fff;font-size:19px">Registro de atividades</h2>
            <p style="margin:6px 0 0;color:rgba(255,255,255,.85);font-size:13px">UFSC — Departamento Artístico Cultural (DAC)</p>
        </div>
        <div style="padding:26px 28px">
            <p style="font-size:15px">Olá, <strong>${escapeHtml(nome || 'Proponente')}</strong>!</p>
            <p style="font-size:14px;color:#555;line-height:1.7">
                Conforme previsto no item 13.1.9 do Edital de Ocupação dos Espaços do DAC,
                solicitamos, por gentileza, o envio de informações complementares sobre a realização
                do evento <strong>${escapeHtml(evento || 'seu evento')}</strong> no DAC, para fins de
                elaboração do relatório das atividades realizadas, incluindo dados como número total de
                público, registros fotográficos, ocorrências, sugestões e demais observações.
            </p>
            <div style="background:#f8f9fb;border:1px solid #e5e7eb;border-radius:8px;padding:14px 16px;margin:20px 0;font-size:13px;line-height:1.7">
                <strong>Término considerado:</strong>
                ${escapeHtml(ultimoEvento?.data || 'Data não informada')}
                ${ultimoEvento?.horario ? ` — ${escapeHtml(ultimoEvento.horario)}` : ''}
            </div>
            <p style="font-size:14px;color:#555;line-height:1.7">
                As informações deverão ser encaminhadas por meio do preenchimento do formulário
                disponível no botão abaixo:
            </p>
            <div style="text-align:center;margin:24px 0">
                <a href="${escapeHtml(link)}" style="display:inline-block;background:#764ba2;color:#fff;text-decoration:none;font-weight:700;padding:13px 22px;border-radius:8px">Preencher registro de atividades</a>
            </div>
            <p style="font-size:13px;color:#666">Pedimos que o formulário seja preenchido até o dia <strong>${escapeHtml(prazo)}</strong>.</p>
            <p style="font-size:13px;color:#555;line-height:1.7">
                Permanecemos à disposição para quaisquer esclarecimentos e agradecemos, desde já,
                pela colaboração.
            </p>
            <hr style="border:0;border-top:1px solid #eee;margin:24px 0">
            <p style="font-size:13px;color:#555;line-height:1.7;margin-bottom:0">
                Atenciosamente,<br><br>
                Comissão de Pauta<br>
                Departamento Artístico Cultural<br>
                Secretaria de Cultura, Arte e Esporte<br>
                Universidade Federal de Santa Catarina<br><br>
                <span style="font-size:12px;color:#777">
                    Dúvidas: <a href="mailto:pautas.dac@contato.ufsc.br" style="color:#764ba2;font-weight:bold">pautas.dac@contato.ufsc.br</a>
                </span>
            </p>
        </div>
    </div>`;
}

async function enviarRegistroAtividadesAutomatico(agendamento, ultimoEvento, agora, forcarReenvio = false) {
    const id = String(agendamento?.id || '').trim();
    const email = String(agendamento?.email || agendamento?.termoDados?.email || '').trim().toLowerCase();
    if (!id || !email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return false;

    const anterior = await obterRegistroAtividadesSalvo(id, agendamento);
    if (!forcarReenvio && (anterior?.concluido === true || anterior?.enviadoEm)) {
        return true;
    }

    const origin = obterOrigemPublicaAutomatica();
    if (!origin) {
        console.error(`❌ [Atividades] Não foi possível enviar automaticamente o novo registro para ${email}: PUBLIC_APP_URL/REPLIT_APP_URL não configurada com HTTPS.`);
        return false;
    }

    const link = `${origin}/registro-atividades?id=${encodeURIComponent(id)}`;
    const nome = agendamento.nome || agendamento.termoDados?.nomeCompleto || 'Proponente';
    const evento = agendamento.evento || agendamento.termoDados?.nomeEvento || 'Seu evento';
    const prazo = formatarDataBrasileiraServidor(adicionarDiasCorridosServidor(agora, ATIVIDADES_PRAZO_DIAS_CORRIDOS));
    const resultado = await sendEmail(
        email,
        `Registro de atividades — ${evento} — DAC/UFSC`,
        criarHtmlLinkRegistroAtividadesAutomatico({ nome, evento, prazo, link, ultimoEvento })
    );
    if (!resultado) {
        console.error(`❌ [Atividades] Falha ao enviar automaticamente o novo registro para ${email}.`);
        return false;
    }

    const salvo = await salvarRegistroAtividades(id, agendamento, {
        ...anterior,
        enviadoEm: agora.toISOString(),
        enviadoPara: email,
        prazo,
        link,
        ultimoEvento: ultimoEvento.fimDate.toISOString()
    });
    if (!salvo) {
        console.error(`❌ [Atividades] Novo registro aceito para ${email}, mas não foi possível salvar o status.`);
    }
    console.log(`✅ [Atividades] Novo Registro de atividades aceito pelo Brevo para ${email}; aguardando confirmação de entrega.`);
    return resultado;
}

function dataApiBrevo(data) {
    return new Date(data).toISOString().slice(0, 10);
}

async function consultarStatusFormularioBrevo(estado) {
    const apiKey = limparConfiguracaoBrevo(process.env.BREVO_API_KEY);
    const mensagens = Array.isArray(estado?.mensagens) ? estado.mensagens : [];
    if (!apiKey || !mensagens.length) return { status: 'unknown' };

    const datas = mensagens
        .map(item => item?.enviadoEm)
        .filter(Boolean)
        .map(item => new Date(item))
        .filter(item => !Number.isNaN(item.getTime()));
    const inicio = datas.length ? new Date(Math.min(...datas.map(item => item.getTime()))) : new Date();
    const fim = new Date();
    const params = new URLSearchParams({
        limit: '500',
        offset: '0',
        sort: 'desc',
        startDate: dataApiBrevo(inicio),
        endDate: dataApiBrevo(fim)
    });

    try {
        const response = await axios.get(
            `https://api.brevo.com/v3/smtp/statistics/events?${params.toString()}`,
            { timeout: BREVO_REQUEST_TIMEOUT_MS, headers: { 'api-key': apiKey } }
        );
        const ids = new Set(mensagens.map(item => item?.messageId).filter(Boolean));
        const eventos = (response.data?.events || []).filter(item => ids.has(item.messageId));
        const tipos = new Set(eventos.map(item => String(item.event || '').toLowerCase()));

        if (tipos.has('delivered')) return { status: 'delivered', evento: 'delivered' };
        if (['hardbounces', 'hard_bounce', 'blocked', 'invalid', 'spam'].some(tipo => tipos.has(tipo))) {
            return { status: 'failed', evento: eventos.at(-1)?.event || 'failed' };
        }
        if (tipos.has('deferred')) return { status: 'deferred', evento: 'deferred' };
        return { status: 'pending' };
    } catch (error) {
        console.warn('⚠️ [Atividades] Não foi possível consultar o status no Brevo:', error.response?.data || error.message);
        return { status: 'unknown' };
    }
}

function criarConfirmacaoNovoRegistroHtml(agendamento, email, ultimoEvento) {
    const nome = agendamento.nome || agendamento.termoDados?.nomeCompleto || 'Proponente';
    const evento = agendamento.evento || agendamento.termoDados?.nomeEvento || 'Seu evento';
    return `
    <div style="font-family:sans-serif;max-width:650px;margin:auto;border:1px solid #ddd;border-radius:12px;overflow:hidden;color:#333">
        <div style="background:linear-gradient(135deg,#667eea,#764ba2);padding:24px 28px">
            <h2 style="margin:0;color:#fff;font-size:19px">Novo Registro de atividades enviado</h2>
            <p style="margin:6px 0 0;color:rgba(255,255,255,.85);font-size:13px">Confirmação automática — DAC/UFSC</p>
        </div>
        <div style="padding:26px 28px;font-size:14px;line-height:1.6">
            <p>O link do Registro de atividades foi enviado ao e-mail do proponente.</p>
            <div style="background:#f8f9fb;border:1px solid #e5e7eb;border-radius:8px;padding:16px 18px;margin:20px 0">
                <p style="margin:0 0 8px"><strong>Proponente:</strong> ${escapeHtml(nome)}</p>
                <p style="margin:0 0 8px"><strong>E-mail:</strong> ${escapeHtml(email)}</p>
                <p style="margin:0 0 8px"><strong>Evento:</strong> ${escapeHtml(evento)}</p>
                <p style="margin:0"><strong>Término considerado:</strong> ${escapeHtml(ultimoEvento.data)} — ${escapeHtml(ultimoEvento.horario)}</p>
            </div>
        </div>
    </div>`;
}

async function processarConfirmacaoNovoRegistro({
    chaveEnvio,
    estado,
    agendamento,
    email,
    ultimoEvento,
    agora
}) {
    if (!estado) return;

    // Marcadores antigos não possuem messageId e não podem ser reconciliados.
    if (!Array.isArray(estado.mensagens) || !estado.mensagens.length) {
        if (
            estado.status !== 'unknown'
            || Number(estado.tentativas || 0) >= ATIVIDADES_MAX_TENTATIVAS
            || (estado.proximaTentativaEm && agora < new Date(estado.proximaTentativaEm))
        ) {
            return;
        }
        const resultado = await enviarRegistroAtividadesAutomatico(agendamento, ultimoEvento, agora, true);
        await redis.set(chaveEnvio, {
            ...estado,
            status: resultado ? 'pending' : 'unknown',
            tentativas: Number(estado.tentativas || 0) + 1,
            ultimaTentativaEm: agora.toISOString(),
            proximaTentativaEm: new Date(agora.getTime() + ATIVIDADES_INTERVALO_REENVIO_MS).toISOString(),
            mensagens: resultado?.messageId
                ? [{ messageId: resultado.messageId, enviadoEm: agora.toISOString() }]
                : []
        });
        return;
    }

    const status = await consultarStatusFormularioBrevo(estado);
    if (status.status === 'delivered') {
        if (
            estado.dacEmailSent === true
            || (estado.dacProximaTentativaEm && agora < new Date(estado.dacProximaTentativaEm))
        ) {
            return;
        }

        const nome = agendamento.nome || agendamento.termoDados?.nomeCompleto || 'Proponente';
        const evento = agendamento.evento || agendamento.termoDados?.nomeEvento || 'Seu evento';
        const confirmacao = await sendEmail(
            ATIVIDADES_CONFIRMACAO_DAC_EMAIL,
            `Novo Registro de atividades entregue — ${evento} — ${nome}`,
            criarConfirmacaoNovoRegistroHtml(agendamento, email, ultimoEvento)
        );
        await redis.set(chaveEnvio, {
            ...estado,
            status: 'delivered',
            proponenteEntregueEm: agora.toISOString(),
            dacEmailSent: Boolean(confirmacao),
            dacEmailTentativaEm: agora.toISOString(),
            dacProximaTentativaEm: confirmacao
                ? null
                : new Date(agora.getTime() + ATIVIDADES_INTERVALO_REENVIO_MS).toISOString()
        });
        if (confirmacao) {
            console.log(`✅ [Atividades] Link entregue para ${email}; confirmação do novo registro enviada ao DAC.`);
        } else {
            console.error(`❌ [Atividades] Link entregue para ${email}, mas a confirmação ao DAC falhou.`);
        }
        return;
    }

    if (
        status.status === 'deferred'
        && Number(estado.tentativas || 0) < ATIVIDADES_MAX_TENTATIVAS
        && (!estado.proximaTentativaEm || agora >= new Date(estado.proximaTentativaEm))
    ) {
        const resultado = await enviarRegistroAtividadesAutomatico(agendamento, ultimoEvento, agora, true);
        await redis.set(chaveEnvio, {
            ...estado,
            status: resultado ? 'pending' : 'unknown',
            tentativas: Number(estado.tentativas || 0) + 1,
            ultimaTentativaEm: agora.toISOString(),
            proximaTentativaEm: new Date(agora.getTime() + ATIVIDADES_INTERVALO_REENVIO_MS).toISOString(),
            mensagens: resultado?.messageId
                ? [...estado.mensagens, { messageId: resultado.messageId, enviadoEm: agora.toISOString() }]
                : estado.mensagens
        });
        return;
    }

    if (status.status === 'failed') {
        console.error(`❌ [Atividades] O Brevo rejeitou o link do registro para ${email}; nenhuma confirmação será enviada ao DAC.`);
    }
}


const DIVULGACAO_MIDIA_ENVIADA_PREFIX = 'divulgacao_midia_enviada:';
const DIVULGACAO_ANTECEDENCIA_MS = 10 * 24 * 60 * 60 * 1000;

function termoAutorizacaoCompleto(agendamento) {
    return agendamento?.termoAssinado === true || agendamento?.termoAssinado === 'true';
}

function obterChaveDivulgacaoInstitucional(agendamento, primeiroEvento) {
    if (!agendamento?.id || !primeiroEvento?.inicioDate) return '';
    return DIVULGACAO_MIDIA_ENVIADA_PREFIX
        + agendamento.id
        + ':'
        + primeiroEvento.inicioDate.toISOString();
}

async function divulgacaoInstitucionalEnviada(agendamento, primeiroEvento) {
    const chave = obterChaveDivulgacaoInstitucional(agendamento, primeiroEvento);
    if (!redis || !chave) return false;
    return Boolean(await redis.get(chave));
}

async function registrarDivulgacaoInstitucionalEnviada(agendamento, primeiroEvento, dados) {
    const chave = obterChaveDivulgacaoInstitucional(agendamento, primeiroEvento);
    if (redis && chave) {
        await redis.set(chave, dados);
    }

    // O painel usa este resumo para pintar o megafone e liberar visualmente
    // o próximo passo. O marcador Redis continua sendo a fonte da trava do
    // cron, inclusive para inscrições legadas.
    if (!agendamento?.isLegada && agendamento?.id) {
        await updateAgendamento(agendamento.id, {
            divulgacaoInstitucional: {
                enviado: true,
                origem: dados.origem,
                enviadoEm: dados.enviadoEm,
                primeiroEvento: dados.primeiroEvento
            }
        });
    }
}

function obterMensagemDivulgacao(configs) {
    const mensagem = String(configs?.mensagemDivulgacao || MENSAGEM_DIVULGACAO || MENSAGEM_DIVULGACAO_PADRAO).trim();
    return mensagem === MENSAGEM_DIVULGACAO_PADRAO_ANTIGA
        ? MENSAGEM_DIVULGACAO_PADRAO
        : mensagem;
}

function personalizarMensagemDivulgacao(mensagem, nome) {
    return String(mensagem || MENSAGEM_DIVULGACAO_PADRAO).replace(
        /\{\{\s*nome(?:\s+do\s+proponente)?\s*\}\}|\[nome(?:\s+do\s+proponente)?\]/gi,
        nome || 'Proponente'
    );
}

function criarHtmlDivulgacaoInstitucional({ nome, mensagem, evento, linkMateriais }) {
    const texto = personalizarMensagemDivulgacao(mensagem, nome);
    const textoHtml = escapeHtml(texto)
        .replace(/divulgadac@contato\.ufsc\.br/gi, matched => '<a href=\"mailto:divulgadac@contato.ufsc.br\" style=\"color:#0e7490;font-weight:600;text-decoration:underline\">' + matched + '</a>')
        .replace(/ivo\.caoe@ufsc\.br/gi, matched => '<a href=\"mailto:ivo.caoe@ufsc.br\" style=\"color:#0e7490;font-weight:600;text-decoration:underline\">' + matched + '</a>')
        .replace(/\n/g, '<br>');
    const blocoEnvioMateriais = linkMateriais
        ? '<div style="margin:24px 0;padding:20px;background:#f0fdfa;border:1px solid #99f6e4;border-radius:10px">'
            + '<p style="margin:0 0 8px;font-size:15px;font-weight:700;color:#115e59">Envie seus materiais pelo formulário seguro</p>'
            + '<p style="margin:0 0 16px;font-size:13px;color:#334155;line-height:1.6">O formulário registra o recebimento e encaminha os arquivos para divulgadac@contato.ufsc.br e ivo.caoe@ufsc.br. O envio por e-mail fora do formulário não atualiza o status no sistema.</p>'
            + '<a href="' + escapeHtml(linkMateriais) + '" style="display:inline-block;padding:12px 18px;background:#0f766e;color:#fff;border-radius:7px;font-weight:700;text-decoration:none">Enviar fotos, release e síntese</a>'
            + '</div>'
        : '';
    return [
        '<div style="font-family:sans-serif;max-width:650px;margin:auto;border:1px solid #ddd;border-radius:12px;overflow:hidden;color:#333">',
        '<div style="background:linear-gradient(135deg,#0f766e,#0e7490);padding:24px 28px">',
        '<h2 style="margin:0;color:#fff;font-size:19px">Divulgação institucional</h2>',
        '<p style="margin:6px 0 0;color:rgba(255,255,255,.85);font-size:13px">UFSC — Departamento Artístico Cultural (DAC)</p>',
        '</div>',
        '<div style="padding:28px">',
        '<div style="font-size:14px;color:#444;line-height:1.8">' + textoHtml + '</div>',
        blocoEnvioMateriais,
        evento ? '<p style="font-size:12px;color:#888;margin-top:24px">Evento: ' + escapeHtml(evento) + '</p>' : '',
        '<hr style="border:0;border-top:1px solid #eee;margin:24px 0">',
        '<p style="font-size:11px;color:#aaa;margin:0">UFSC — Secretaria de Cultura, Arte e Esporte · Departamento Artístico Cultural (DAC)</p>',
        '</div>',
        '</div>'
    ].join('');
}

function criarHtmlAvisoDivulgacaoParaDac({ nome, email, evento, origem, enviadoEm }) {
    const origemTexto = origem === 'automático'
        ? 'automático — disparo de 10 dias antes'
        : (origem || 'manual');
    return '<div style="font-family:sans-serif;max-width:650px;margin:auto;border:1px solid #ddd;border-radius:12px;overflow:hidden;color:#333">'
        + '<div style="background:linear-gradient(135deg,#0f766e,#0e7490);padding:24px 28px">'
        + '<h2 style="margin:0;color:#fff;font-size:19px">Aviso de divulgação institucional</h2>'
        + '<p style="margin:6px 0 0;color:rgba(255,255,255,.85);font-size:13px">DAC — acompanhamento de envios</p>'
        + '</div>'
        + '<div style="padding:28px;font-size:14px;color:#444;line-height:1.8">'
        + '<p>O email de divulgação institucional foi enviado ao proponente.</p>'
        + '<p><strong>Proponente:</strong> ' + escapeHtml(nome) + '<br>'
        + '<strong>Email:</strong> <a href="mailto:' + escapeHtml(email) + '">' + escapeHtml(email) + '</a><br>'
        + '<strong>Evento:</strong> ' + escapeHtml(evento) + '<br>'
        + '<strong>Origem:</strong> ' + escapeHtml(origemTexto) + '<br>'
        + '<strong>Enviado em:</strong> ' + escapeHtml(enviadoEm) + '</p>'
        + '<hr style="border:0;border-top:1px solid #eee;margin:24px 0">'
        + '<p style="font-size:11px;color:#aaa;margin:0">UFSC — Secretaria de Cultura, Arte e Esporte · Departamento Artístico Cultural (DAC)</p>'
        + '</div></div>';
}

async function enviarDivulgacaoInstitucional(agendamento, mensagem, origem) {
    const email = String(agendamento?.email || '').trim().toLowerCase();
    const nome = agendamento?.nome || agendamento?.termoDados?.nomeCompleto || 'Proponente';
    const evento = agendamento?.evento || agendamento?.termoDados?.nomeEvento || 'seu evento';
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
    const linkMateriais = agendamento?.isLegada === true
        ? ''
        : criarLinkEnvioMateriaisDivulgacao(agendamento?.id);
    if (agendamento?.isLegada !== true && !linkMateriais) {
        console.error('❌ [Divulgação] Não foi possível gerar o link seguro para envio dos materiais.');
        return null;
    }
    const mensagemEmail = agendamento?.isLegada === true
        && String(mensagem || '').trim() === MENSAGEM_DIVULGACAO_PADRAO
        ? MENSAGEM_DIVULGACAO_PADRAO_ANTIGA
        : mensagem;
    const assunto = 'Divulgação institucional — ' + evento + ' — DAC/UFSC';
    const resultado = await sendEmail(
        email,
        assunto,
        criarHtmlDivulgacaoInstitucional({ nome, mensagem: mensagemEmail, evento, linkMateriais })
    );
    if (!resultado) return null;
    const enviadoEm = new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
    const avisoAssunto = 'Aviso: divulgação institucional enviada — ' + evento + ' — DAC/UFSC';
    const aviso = await sendEmail(
        DIVULGACAO_DAC_EMAIL,
        avisoAssunto,
        criarHtmlAvisoDivulgacaoParaDac({ nome, email, evento, origem, enviadoEm })
    );
    if (aviso) {
        console.log('✅ [Divulgação] Aviso de envio encaminhado para ' + DIVULGACAO_DAC_EMAIL + '.');
    } else {
        console.error('❌ [Divulgação] O email ao proponente foi aceito, mas o aviso para ' + DIVULGACAO_DAC_EMAIL + ' falhou.');
    }
    console.log('✅ [Divulgação] E-mail ' + (origem || 'manual') + ' aceito pelo Brevo para ' + email + '.');
    return resultado;
}

const DIVULGACAO_MATERIAIS_DESTINATARIOS = [
    'divulgadac@contato.ufsc.br',
    'ivo.caoe@ufsc.br'
];
const DIVULGACAO_MATERIAIS_LOCK_PREFIX = 'divulgacao_materiais_envio_lock:';
const DIVULGACAO_MATERIAIS_UPLOADS_PREFIX = 'divulgacao_materiais_uploads:';

async function buscarInscricaoAutorizadaMateriais(id, token) {
    const idNormalizado = normalizarIdInscricao(id);
    if (!idNormalizado || !validarTokenMateriaisDivulgacao(blobReadWriteToken, idNormalizado, token)) {
        return null;
    }
    const inscricao = (await getAgendamentos())
        .find(item => String(item.id) === idNormalizado);
    if (!inscricao
        || (inscricao.inscricaoTeste === true && inscricao.inscricaoTesteConcluida !== true)
        || inscricao.inscricaoTesteConcluida === false
        || !termoAutorizacaoCompleto(inscricao)) {
        return null;
    }
    return inscricao;
}

function criarEmailMateriaisDivulgacaoHtml({ inscricao, resumo, documentos, recebidoEm }) {
    const evento = inscricao.evento || inscricao.termoDados?.nomeEvento || 'Evento DAC';
    const nome = inscricao.nome || inscricao.termoDados?.nomeCompleto || 'Proponente';
    const listaArquivos = documentos.map(documento =>
        '<li style="margin:0 0 6px">' + escapeHtml(documento.nome) + '</li>'
    ).join('');
    return '<div style="font-family:sans-serif;max-width:680px;margin:auto;border:1px solid #ddd;border-radius:12px;overflow:hidden;color:#333">'
        + '<div style="background:linear-gradient(135deg,#0f766e,#0e7490);padding:24px 28px">'
        + '<h2 style="margin:0;color:#fff;font-size:19px">Materiais de divulgação recebidos</h2>'
        + '<p style="margin:6px 0 0;color:rgba(255,255,255,.85);font-size:13px">DAC — Departamento Artístico Cultural da UFSC</p>'
        + '</div>'
        + '<div style="padding:28px;font-size:14px;color:#444;line-height:1.7">'
        + '<p><strong>Evento:</strong> ' + escapeHtml(evento) + '<br>'
        + '<strong>Proponente:</strong> ' + escapeHtml(nome) + '<br>'
        + '<strong>Enviado em:</strong> ' + escapeHtml(recebidoEm) + '</p>'
        + '<p><strong>Síntese do evento:</strong><br>' + escapeHtml(resumo).replace(/\n/g, '<br>') + '</p>'
        + '<p><strong>Arquivos anexados:</strong></p><ul>' + listaArquivos + '</ul>'
        + '<p style="font-size:12px;color:#64748b">Os mesmos arquivos ficam vinculados à inscrição no painel administrativo.</p>'
        + '</div></div>';
}

async function obterInscricaoDaSolicitacaoMateriais(req) {
    const { id, token } = req.method === 'GET' ? req.query : (req.body || {});
    return buscarInscricaoAutorizadaMateriais(id, token);
}

async function reservarUploadMaterialDivulgacao(id, pathname, tamanho) {
    const key = DIVULGACAO_MATERIAIS_UPLOADS_PREFIX + id;
    const lockKey = key + ':lock';
    const lockValue = randomUUID();
    const lock = await redis.set(lockKey, lockValue, { nx: true, ex: 10 });
    if (!lock) throw new Error('Outro upload está sendo autorizado. Tente novamente.');

    try {
        const reserva = `${tamanho}:${pathname}`;
        const adicionada = await redis.sadd(key, reserva);
        await redis.expire(key, 60 * 60);
        const reservas = await redis.smembers(key);
        const totalReservado = reservas.reduce((total, item) => {
            const tamanhoReservado = Number(String(item).split(':', 1)[0]);
            return total + (Number.isSafeInteger(tamanhoReservado) ? tamanhoReservado : 0);
        }, 0);
        if (reservas.length > MAX_MATERIAL_FILES * 2
            || totalReservado > MAX_MATERIAL_TOTAL_BYTES * 2) {
            if (adicionada) await redis.srem(key, reserva);
            throw new Error('O limite de tentativas de upload desta inscrição foi atingido.');
        }
    } finally {
        const lockAtual = await redis.get(lockKey).catch(() => null);
        if (lockAtual === lockValue) await redis.del(lockKey).catch(() => null);
    }
}

app.post('/api/divulgacao-materiais/inscricao', async (req, res) => {
    if (!redis || !blobStorageReady) {
        return res.status(503).json({ error: 'O envio de materiais está temporariamente indisponível.' });
    }
    try {
        const inscricao = await obterInscricaoDaSolicitacaoMateriais(req);
        if (!inscricao) return res.status(404).json({ error: 'Este link de envio não é válido ou não está mais disponível.' });
        const materiais = inscricao.divulgacaoMateriais || {};
        return res.json({
            success: true,
            evento: inscricao.evento || inscricao.termoDados?.nomeEvento || 'Evento DAC',
            recebido: materiais.recebido === true,
            recebidoEm: materiais.recebidoEm || null,
            encaminhamento: materiais.encaminhamento?.status || null
        });
    } catch (error) {
        console.error('❌ [/api/divulgacao-materiais/inscricao] erro:', error.message);
        return res.status(500).json({ error: 'Não foi possível carregar este formulário.' });
    }
});

app.post('/api/divulgacao-materiais/upload-token', async (req, res) => {
    if (!redis || !blobStorageReady) {
        return res.status(503).json({ error: 'O envio de materiais está temporariamente indisponível.' });
    }
    try {
        const result = await handleUpload({
            body: req.body,
            request: req,
            token: blobReadWriteToken,
            onBeforeGenerateToken: async (pathname, clientPayload) => {
                let dados;
                try {
                    dados = JSON.parse(clientPayload || '{}');
                } catch {
                    throw new Error('Dados do arquivo inválidos.');
                }
                const inscricao = await buscarInscricaoAutorizadaMateriais(dados.id, dados.token);
                if (!inscricao) throw new Error('Este link de envio não é válido ou não está mais disponível.');
                if (inscricao.divulgacaoMateriais?.recebido === true) {
                    throw new Error('Os materiais desta inscrição já foram recebidos.');
                }
                const nome = String(dados.nome || '');
                const mimeType = normalizarMimeType(dados.mimeType);
                const tamanho = Number(dados.tamanho);
                if (!pathnameMaterialDivulgacaoValido(pathname, dados.id)
                    || !obterMimeTypeMaterial(nome)
                    || mimeType !== obterMimeTypeMaterial(nome)) {
                    throw new Error('Tipo ou caminho de arquivo não permitido.');
                }
                if (!Number.isSafeInteger(tamanho) || tamanho < 1 || tamanho > MAX_MATERIAL_FILE_BYTES) {
                    throw new Error('Cada arquivo pode ter até 10 MB.');
                }
                await reservarUploadMaterialDivulgacao(dados.id, pathname, tamanho);
                return {
                    maximumSizeInBytes: MAX_MATERIAL_FILE_BYTES,
                    validUntil: Date.now() + 60 * 60 * 1000,
                    addRandomSuffix: false
                };
            }
        });
        return res.status(200).json(result);
    } catch (error) {
        console.error('❌ [/api/divulgacao-materiais/upload-token] erro:', error.message);
        return res.status(400).json({ error: 'Não foi possível autorizar o envio deste arquivo.' });
    }
});

app.post('/api/divulgacao-materiais/registrar', async (req, res) => {
    if (!redis || !blobStorageReady) {
        return res.status(503).json({ error: 'O envio de materiais está temporariamente indisponível.' });
    }

    const id = normalizarIdInscricao(req.body?.id);
    const token = req.body?.token;
    const resumo = String(req.body?.resumo || '').replace(/\r\n/g, '\n').trim();
    const arquivos = req.body?.arquivos;
    if (!id || !validarTokenMateriaisDivulgacao(blobReadWriteToken, id, token)) {
        return res.status(404).json({ error: 'Este link de envio não é válido ou não está mais disponível.' });
    }
    if (!resumo || resumo.length > 3000) {
        return res.status(400).json({ error: 'Preencha a síntese do evento (até 3.000 caracteres).' });
    }
    const validacao = validarListaMateriais(arquivos, id);
    if (!validacao.valido) return res.status(400).json({ error: validacao.erro });

    const lockKey = DIVULGACAO_MATERIAIS_LOCK_PREFIX + id;
    const lockValue = randomUUID();
    try {
        const inscricaoInicial = await buscarInscricaoAutorizadaMateriais(id, token);
        if (!inscricaoInicial) return res.status(404).json({ error: 'Este link de envio não é válido ou não está mais disponível.' });
        if (inscricaoInicial.divulgacaoMateriais?.recebido === true) {
            return res.status(409).json({ error: 'Os materiais desta inscrição já foram recebidos.' });
        }
        const lock = await redis.set(lockKey, lockValue, { nx: true, ex: 120 });
        if (!lock) return res.status(409).json({ error: 'Este envio já está sendo processado. Aguarde um instante.' });

        const inscricao = await buscarInscricaoAutorizadaMateriais(id, token);
        if (!inscricao) return res.status(404).json({ error: 'Este link de envio não é válido ou não está mais disponível.' });
        if (inscricao.divulgacaoMateriais?.recebido === true) {
            return res.status(409).json({ error: 'Os materiais desta inscrição já foram recebidos.' });
        }

        const documentos = [];
        const anexosEmail = [];
        for (const arquivo of arquivos) {
            const nome = String(arquivo.nome || '').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 255);
            const mimeEsperado = obterMimeTypeMaterial(nome);
            const pathname = String(arquivo.pathname || '');
            let metadata;
            try {
                metadata = await headBlob(pathname, blobOptions({ access: 'private' }));
            } catch {
                return res.status(400).json({ error: 'Um dos arquivos não foi encontrado no armazenamento. Tente enviá-lo novamente.' });
            }
            if (metadata.pathname !== pathname
                || metadata.size !== Number(arquivo.tamanho)
                || metadata.size > MAX_MATERIAL_FILE_BYTES
                || normalizarMimeType(metadata.contentType) !== mimeEsperado) {
                return res.status(400).json({ error: 'Um dos arquivos não corresponde ao tipo ou tamanho informado.' });
            }
            const arquivoBlob = await getBlob(metadata.url, blobOptions({ access: 'private', useCache: false }));
            if (arquivoBlob.statusCode !== 200 || !arquivoBlob.stream) {
                return res.status(400).json({ error: 'Não foi possível ler um dos arquivos enviados.' });
            }
            const conteudo = await streamParaBuffer(arquivoBlob.stream);
            if (conteudo.length !== metadata.size || !validarAssinaturaMaterial(conteudo, mimeEsperado)) {
                return res.status(400).json({ error: 'O conteúdo de um dos arquivos não corresponde ao formato permitido.' });
            }
            const documento = {
                id: randomUUID(),
                pathname: metadata.pathname,
                blobUrl: metadata.url,
                nome,
                mimeType: mimeEsperado,
                tamanho: metadata.size,
                campo: 'divulgacaoMateriais',
                categoria: 'Materiais de divulgação',
                enviadoEm: new Date().toISOString()
            };
            documentos.push(documento);
            anexosEmail.push({ name: normalizarNomeMaterial(nome), content: conteudo.toString('base64') });
        }

        const recebidoEm = new Date().toISOString();
        const recebidoEmTexto = new Date(recebidoEm).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
        const documentosAtuais = Array.isArray(inscricao.documentos) ? inscricao.documentos : [];
        const registroMateriais = {
            recebido: true,
            recebidoEm,
            resumo,
            documentoIds: documentos.map(documento => documento.id),
            encaminhamento: { status: 'pendente' }
        };
        const salvos = await updateAgendamento(id, {
            documentos: [...documentosAtuais, ...documentos],
            divulgacaoMateriais: registroMateriais
        });
        if (!salvos) return res.status(500).json({ error: 'Não foi possível registrar o recebimento no sistema.' });
        await redis.del(DIVULGACAO_MATERIAIS_UPLOADS_PREFIX + id).catch(() => null);

        const evento = inscricao.evento || inscricao.termoDados?.nomeEvento || 'Evento DAC';
        const resultadoEmail = await sendEmail(
            DIVULGACAO_MATERIAIS_DESTINATARIOS,
            `Materiais de divulgação recebidos — ${evento} — DAC/UFSC`,
            criarEmailMateriaisDivulgacaoHtml({
                inscricao,
                resumo,
                documentos,
                recebidoEm: recebidoEmTexto
            }),
            anexosEmail
        );
        const encaminhamentoStatus = resultadoEmail ? 'enviado' : 'falhou';
        const atualizado = await updateAgendamento(id, {
            divulgacaoMateriais: {
                ...registroMateriais,
                encaminhamento: {
                    status: encaminhamentoStatus,
                    enviadoEm: resultadoEmail ? new Date().toISOString() : null,
                    messageId: resultadoEmail?.messageId || null
                }
            }
        });
        if (!atualizado) {
            console.error(`❌ [Divulgação] Materiais recebidos para ${id}, mas o estado do encaminhamento não pôde ser atualizado.`);
        }

        console.log(`✅ [Divulgação] Materiais registrados para ${id}; encaminhamento ${encaminhamentoStatus}.`);
        return res.json({
            success: true,
            recebido: true,
            emailEncaminhado: Boolean(resultadoEmail),
            aviso: resultadoEmail
                ? ''
                : 'Os materiais foram recebidos, mas o encaminhamento automático por e-mail não foi confirmado.'
        });
    } catch (error) {
        console.error('❌ [/api/divulgacao-materiais/registrar] erro:', error.message);
        return res.status(500).json({ error: 'Não foi possível concluir o envio dos materiais.' });
    } finally {
        const lockAtual = await redis.get(lockKey).catch(() => null);
        if (lockAtual === lockValue) await redis.del(lockKey).catch(() => null);
    }
});

async function verificarEnviosAutomaticosDivulgacao() {
    if (!redis || !process.env.BREVO_API_KEY) return;
    try {
        const agora = new Date();
        const configs = await getConfigs('cron divulgação institucional');
        const mensagem = obterMensagemDivulgacao(configs);
        const agendamentos = (await getAgendamentos()).filter(agendamento => !ehRascunhoUnificado(agendamento));
        for (const agendamento of agendamentos) {
            if (!termoAutorizacaoCompleto(agendamento)) {
                console.log(`ℹ️ [Divulgação] Aguardando termo verde para ${agendamento.id || agendamento.email}.`);
                continue;
            }
            const email = String(agendamento.email || '').trim().toLowerCase();
            if (!agendamento.id || !email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) continue;
            let primeiroEvento = obterInicioDoPrimeiroEvento(agendamento);
            if (!primeiroEvento && agendamento.isLegada) {
                const eventosLegados = await buscarDatasCalendarioLegada(agendamento.evento);
                primeiroEvento = obterInicioDoPrimeiroEvento({ ...agendamento, calendarDates: eventosLegados });
            }
            if (!primeiroEvento) continue;
            const disparoEm = new Date(primeiroEvento.inicioDate.getTime() - DIVULGACAO_ANTECEDENCIA_MS);
            if (agora < disparoEm) continue;
            if (await divulgacaoInstitucionalEnviada(agendamento, primeiroEvento)) continue;
            const resultado = await enviarDivulgacaoInstitucional(agendamento, mensagem, 'automático');
            if (!resultado) continue;
            await registrarDivulgacaoInstitucionalEnviada(agendamento, primeiroEvento, {
                status: 'sent', origem: 'automatica', email,
                enviadoEm: agora.toISOString(),
                primeiroEvento: primeiroEvento.inicioDate.toISOString(), mensagem
            });
        }
    } catch (error) {
        console.error('❌ [Divulgação] Erro na verificação automática:', error.message);
    }
}

async function verificarEnviosAutomaticosFormulario() {
    if (!redis || !process.env.BREVO_API_KEY) return;
    try {
        const agora = new Date();
        const agendamentosRedis = await getAgendamentos();
        console.log(`[Atividades] ${agendamentosRedis.length} inscrição(ões) atuais carregada(s) do Redis.`);

        let agendamentosLegados = [];
        try {
            agendamentosLegados = await executarComPrazo(
                () => buscarInscricoesLegadasParaAtividades(),
                ATIVIDADES_LEGADAS_TIMEOUT_MS,
                'Busca de inscrições legadas'
            );
            console.log(`[Atividades] ${agendamentosLegados.length} inscrição(ões) legada(s) carregada(s).`);
        } catch (error) {
            console.warn(`⚠️ [Atividades] Consulta legada ignorada nesta execução: ${error.message}`);
        }

        const agendamentos = [...agendamentosRedis, ...agendamentosLegados]
            .filter((agendamento, index, lista) =>
                lista.findIndex(item => String(item.id) === String(agendamento.id)) === index
            )
            .filter(agendamento => !ehRascunhoUnificado(agendamento));
        for (const agendamento of agendamentos) {
            if (!termoAutorizacaoCompleto(agendamento)) {
                console.log(`ℹ️ [Atividades] Aguardando termo verde para ${agendamento.id || agendamento.email}.`);
                continue;
            }
            const email = String(agendamento.email || '').trim().toLowerCase();
            if (!agendamento.id || !email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) continue;
            let primeiroEvento = obterInicioDoPrimeiroEvento(agendamento);
            let ultimoEvento = obterFimDoUltimoEvento(agendamento);
            if ((!primeiroEvento || !ultimoEvento) && agendamento.isLegada) {
                const eventosLegados = await buscarDatasCalendarioLegada(agendamento.evento);
                const agendamentoComEventos = { ...agendamento, calendarDates: eventosLegados };
                primeiroEvento = primeiroEvento || obterInicioDoPrimeiroEvento(agendamentoComEventos);
                ultimoEvento = ultimoEvento || obterFimDoUltimoEvento(agendamentoComEventos);
                if (ultimoEvento) {
                    console.log(`ℹ️ [Atividades] Evento legado localizado no calendário para ${agendamento.email}.`);
                }
            }
            if (!primeiroEvento || !ultimoEvento) continue;
            if (!await divulgacaoInstitucionalEnviada(agendamento, primeiroEvento)) {
                console.log(`ℹ️ [Atividades] Aguardando divulgação institucional enviada para ${agendamento.id}.`);
                continue;
            }
            const primeiraTentativaEm = new Date(ultimoEvento.fimDate.getTime() + ATIVIDADES_ATRASO_INICIAL_MS);
            if (agora < primeiraTentativaEm) continue;

            console.log(`ℹ️ [Atividades] Inscrição elegível verificada: ${agendamento.id} (${email}).`);

            const chaveNovoRegistro = `${REGISTRO_ATIVIDADES_ENVIADO_PREFIX}${agendamento.id}:${ultimoEvento.fimDate.toISOString()}`;
            const estadoNovoRegistro = await redis.get(chaveNovoRegistro);
            if (!estadoNovoRegistro) {
                const novoRegistroEnviado = await enviarRegistroAtividadesAutomatico(agendamento, ultimoEvento, agora);
                await redis.set(chaveNovoRegistro, {
                    status: novoRegistroEnviado ? 'pending' : 'unknown',
                    email,
                    tentativas: 1,
                    enviadoEm: agora.toISOString(),
                    ultimaTentativaEm: agora.toISOString(),
                    proximaTentativaEm: new Date(agora.getTime() + ATIVIDADES_INTERVALO_REENVIO_MS).toISOString(),
                    ultimoEvento: ultimoEvento.fimDate.toISOString(),
                    mensagens: novoRegistroEnviado?.messageId
                        ? [{ messageId: novoRegistroEnviado.messageId, enviadoEm: agora.toISOString() }]
                        : []
                });
            } else {
                await processarConfirmacaoNovoRegistro({
                    chaveEnvio: chaveNovoRegistro,
                    estado: estadoNovoRegistro,
                    agendamento,
                    email,
                    ultimoEvento,
                    agora
                });
            }
        }
    } catch (error) {
        console.error('❌ [Atividades] Erro na verificação automática:', error.message);
    }
}

// A Vercel Cron chama esta rota em produção para executar a verificação
// periódica. O intervalo local continua ativo no Replit, mas não é confiável
// em funções serverless porque a instância pode ser encerrada entre requisições.
app.get('/api/cron/verificar-atividades', async (req, res) => {
    const autorizacao = String(req.headers.authorization || '');
    const cronSecret = limparConfiguracaoBrevo(process.env.CRON_SECRET);
    if (!cronSecret || autorizacao !== `Bearer ${cronSecret}`) {
        return res.status(401).json({ error: 'Não autorizado' });
    }

    try {
        await verificarEnviosAutomaticosFormulario();
        await verificarEnviosAutomaticosDivulgacao();
        return res.json({ success: true });
    } catch (error) {
        console.error('❌ [Cron] Falha ao verificar envios automáticos de atividades:', error.message);
        return res.status(500).json({ error: 'Falha ao verificar envios automáticos.' });
    }
});

async function buscarEventosCalendarioParaReserva(etapas, local) {
    const datas = Object.values(etapas || {})
        .flatMap(value => Array.isArray(value) ? value : [value])
        .map(item => String(item?.data || ''))
        .filter(data => /^\d{4}-\d{2}-\d{2}$/.test(data))
        .sort();
    if (!datas.length) return [];

    if (!googleAuthClient) await initGoogleAuth();
    if (!googleAuthClient) throw new Error('Autenticação do Google Calendar indisponível.');

    const localKey = String(local || 'teatro').toLowerCase();
    const calendarIds = UNIFICAR_ESPACOS
        ? [...new Set(Object.values(CALENDAR_IDS).filter(Boolean))]
        : [...new Set([CALENDAR_IDS[localKey] || CALENDAR_IDS.teatro].filter(Boolean))];
    if (!calendarIds.length) throw new Error('Nenhum calendário está configurado.');

    const [year, month, day] = datas[datas.length - 1].split('-').map(Number);
    const dataFimExclusiva = new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
    const timeMin = `${datas[0]}T00:00:00-03:00`;
    const timeMax = `${dataFimExclusiva}T00:00:00-03:00`;
    const respostas = await Promise.all(calendarIds.map(async calendarId => ({
        calendarId,
        eventos: (await calendar.events.list({
            auth: googleAuthClient,
            calendarId,
            timeMin,
            timeMax,
            singleEvents: true,
            orderBy: 'startTime',
            maxResults: 2500,
            timeout: ATIVIDADES_GOOGLE_TIMEOUT_MS
        })).data.items || []
    })));

    const agendamentos = await getAgendamentos();
    const officializedRegistrationIds = new Set(
        agendamentos
            .filter(item => horariosHomologados(item) && item?.id)
            .map(item => String(item.id))
    );
    return respostas.flatMap(({ calendarId, eventos }) => eventos.map(event => ({
        start: event.start?.dateTime || event.start?.date || '',
        end: event.end?.dateTime || event.end?.date || '',
        status: event.status || '',
        registrationId: String(event.extendedProperties?.private?.dac_inscricao_id || ''),
        local: calendarId === CALENDAR_IDS.igrejinha ? 'igrejinha' : 'teatro',
        source: classifyCalendarEventSource(event, officializedRegistrationIds, SERVICE_ACCOUNT_EMAIL)
    }))).filter(event => event.start && event.end);
}

app.post('/api/agendar', async (req, res) => {
    try {
        const { nome, email, telefone, evento, etapas, local, modoTeste = false } = req.body;
        if (!nome || !email || !telefone || !evento || !etapas) {
            return res.status(400).json({ error: 'Todos os campos são obrigatórios' });
        }
        const eventoEtapa = etapas.evento;
        const temEvento = Array.isArray(eventoEtapa) ? eventoEtapa.length > 0 : !!eventoEtapa;
        if (!temEvento) {
            return res.status(400).json({ error: 'É obrigatório informar pelo menos uma data de Evento para finalizar a inscrição.' });
        }
        const localKey = (local || 'teatro').toLowerCase();

        const erroRegraCronograma = validateScheduleRules(etapas, SOMENTE_FINSEMANA, DATAS_LIBERADAS, DATAS_BLOQUEADAS, BLOQUEAR_MANHA_FIMDESEMANA);
        if (erroRegraCronograma) return res.status(400).json({ error: erroRegraCronograma });

        // Horários oficializados nunca voltam a disputar, mesmo com a disputa
        // geral ativada. Quando a disputa está desativada, todos os registros
        // de sistema continuam sendo tratados como conflito.
        const existentes = await getAgendamentos();
        const conflito = existentes.some(ex => {
            if (ehRascunhoUnificado(ex) || !shouldBlockScheduleConflict(ex, PERMITIR_DISPUTA)) return false;
            return schedulesConflict(etapas, ex.etapas, MINIMUM_REST_INTERVAL_MINUTES, {
                compareDifferentLocations: UNIFICAR_ESPACOS,
                firstLocation: localKey,
                secondLocation: ex.local
            });
        });
        if (conflito) {
            return res.status(409).json({
                error: PERMITIR_DISPUTA
                    ? 'Um ou mais horários selecionados já foram oficializados e não podem receber outra inscrição.'
                    : 'Este horário já está ocupado em um dos espaços. A disputa de horários está desativada.'
            });
        }
        let eventosCalendario;
        try {
            eventosCalendario = await buscarEventosCalendarioParaReserva(etapas, localKey);
        } catch (error) {
            console.error('[Agendamento] Falha ao validar o intervalo de descanso no calendário:', error.message);
            return res.status(503).json({
                error: 'Não foi possível confirmar o intervalo de 1 hora no calendário. Tente novamente.'
            });
        }
        if (scheduleConflictsWithCalendarEvents(etapas, eventosCalendario, MINIMUM_REST_INTERVAL_MINUTES, {
            compareDifferentLocations: UNIFICAR_ESPACOS,
            firstLocation: localKey,
            allowCompetition: PERMITIR_DISPUTA
        })) {
            return res.status(409).json({
                error: 'Mantenha pelo menos 1 hora livre entre este horário e outros agendamentos do espaço.'
            });
        }
        const calId = CALENDAR_IDS[localKey] || CALENDAR_IDS.teatro;
        const localNome = localKey === 'igrejinha' ? 'Igrejinha da UFSC' : 'Teatro Carmen Fossari';
        const formatarData = (dataStr) => {
            const [year, month, day] = dataStr.split('-');
            return `${day}/${month}/${year}`;
        };
        const gerarTabelaEtapas = (etapas) => {
            let html = '<table style="width: 100%; border-collapse: collapse; margin-top: 10px;">';
            html += '<tr style="background: #f8f9fa;"><th style="border: 1px solid #ddd; padding: 8px; text-align: left;">Etapa</th><th style="border: 1px solid #ddd; padding: 8px; text-align: left;">Data</th><th style="border: 1px solid #ddd; padding: 8px; text-align: left;">Horário</th></tr>';
            const nomesEtapas = { ensaio: 'Ensaio', montagem: 'Montagem', evento: 'Evento', desmontagem: 'Desmontagem' };
            for (const key in etapas) {
                const itens = Array.isArray(etapas[key]) ? etapas[key] : [etapas[key]];
                itens.forEach((item, index) => {
                    const label = itens.length > 1 ? `${nomesEtapas[key]} ${index + 1}` : nomesEtapas[key];
                    html += `<tr><td style="border: 1px solid #ddd; padding: 8px;"><strong>${label}</strong></td><td style="border: 1px solid #ddd; padding: 8px;">${formatarData(item.data)}</td><td style="border: 1px solid #ddd; padding: 8px;">${item.horario}</td></tr>`;
                });
            }
            html += '</table>';
            return html;
        };
        const tabelaHtml = gerarTabelaEtapas(etapas);
        const adminEmail = process.env.ADMIN_EMAIL || 'agendac.ufsc@gmail.com';
        const idAgendamento = Date.now().toString();

        // Salvar no Redis ANTES dos e-mails — garante que a inscrição não se perde se o e-mail falhar
        // No modo unificado, esta chamada cria apenas um rascunho: e-mails,
        // painel e Google Calendar só são acionados na conclusão da inscrição.
        await saveAgendamento({
            id: idAgendamento, nome, email, telefone, evento, etapas,
            local: localKey, localNome, calendarId: calId,
            timestamp: new Date().toLocaleString('pt-BR'),
            calendarSynced: false,
            intervaloDescansoMinutos: MINIMUM_REST_INTERVAL_MINUTES,
            inscricaoTeste: modoTeste === true
        });

        if (modoTeste === true) {
            return res.json({
                success: true,
                id: idAgendamento,
                rascunho: true,
                uploadCapability: criarComprovanteUploadInscricao(idAgendamento)
            });
        }

        // Nesta rota é criada apenas a primeira etapa. Nenhum e-mail é enviado
        // aqui: o envio só ocorre depois que a segunda etapa for encontrada e
        // validada como completa pelo fluxo de finalização.
        res.json({ success: true, id: idAgendamento, pendente: true });
    } catch (error) {
        res.status(500).json({ error: 'Erro interno ao processar agendamento.' });
    }
});

function criarHtmlComprovanteInscricaoTeste(dados) {
    const etapas = Object.entries(dados.etapas || {}).flatMap(([tipo, valores]) => {
        const nomes = { ensaio: 'Ensaio', montagem: 'Montagem', evento: 'Evento', desmontagem: 'Desmontagem' };
        return (Array.isArray(valores) ? valores : [valores]).map((item, index) => {
            const label = (Array.isArray(valores) && valores.length > 1) ? `${nomes[tipo] || tipo} ${index + 1}` : (nomes[tipo] || tipo);
            const data = String(item?.data || '').split('-').reverse().join('/');
            return `<tr><td style="border:1px solid #ddd;padding:8px"><strong>${escapeHtml(label)}</strong></td><td style="border:1px solid #ddd;padding:8px">${escapeHtml(data)}</td><td style="border:1px solid #ddd;padding:8px">${escapeHtml(item?.horario || '')}</td></tr>`;
        });
    }).join('');
    const campos = [
        ['Tipo de proponente', dados.tipoProponente],
        ['Categoria da proposta', dados.categoriaProposta],
        ['Vínculo com a UFSC', dados.vinculoUfsc],
        ['Área/segmento', dados.areas],
        ['Finalidade', dados.finalidade],
        ['Acessibilidade comunicacional', dados.acessibilidade],
        ['Recursos de acessibilidade', dados.recursosAcessibilidade],
        ['Gratuidade do evento', dados.gratuidade],
        ['Projeto do DAC', dados.projetoDac || 'Não se aplica'],
        ['Sinopse/descrição', dados.sinopse],
        ['Relevância cultural e impacto social', dados.relevancia]
    ].filter(([, valor]) => valor !== undefined && valor !== null && valor !== '');
    const camposHtml = campos.map(([label, valor]) =>
        `<p style="margin:0 0 8px;font-size:13px"><strong>${escapeHtml(label)}:</strong> ${escapeHtml(Array.isArray(valor) ? valor.join(', ') : valor)}</p>`
    ).join('');
    return `
    <div style="font-family:sans-serif;max-width:680px;margin:auto;border:1px solid #ddd;border-radius:12px;overflow:hidden;color:#333">
        <div style="background:linear-gradient(135deg,#667eea,#764ba2);padding:24px 30px;text-align:center">
            <h2 style="margin:0;color:#fff;font-size:20px">Inscrição validada com sucesso</h2>
            <p style="margin:7px 0 0;color:rgba(255,255,255,.85);font-size:13px">Comprovante de inscrição — DAC/UFSC</p>
        </div>
        <div style="padding:28px 30px">
            <p style="font-size:15px">Olá, <strong>${escapeHtml(dados.nome)}</strong>!</p>
            <p style="font-size:14px;line-height:1.6">Sua inscrição foi concluída com sucesso. A proposta será submetida à avaliação da Comissão de Avaliação. Você receberá, em breve, um e-mail com o resultado da análise.</p>
            <div style="background:#f8f9fb;border:1px solid #e5e7eb;border-radius:8px;padding:16px 18px;margin:20px 0">${camposHtml}</div>
            <p style="font-size:14px;font-weight:600;margin:0 0 8px">Cronograma solicitado</p>
            <table style="width:100%;border-collapse:collapse;font-size:13px">
                <tr style="background:#f8f9fa"><th style="border:1px solid #ddd;padding:8px;text-align:left">Etapa</th><th style="border:1px solid #ddd;padding:8px;text-align:left">Data</th><th style="border:1px solid #ddd;padding:8px;text-align:left">Horário</th></tr>
                ${etapas || '<tr><td colspan="3" style="border:1px solid #ddd;padding:8px">Não informado</td></tr>'}
            </table>
            <p style="font-size:13px;color:#555;margin-top:22px">Em caso de dúvidas, entre em contato com <a href="mailto:pautas.dac@contato.ufsc.br" style="color:#764ba2;font-weight:bold">pautas.dac@contato.ufsc.br</a>.</p>
        </div>
    </div>`;
}

app.post('/api/finalizar-inscricao-teste', async (req, res) => {
    const dados = req.body || {};
    const id = String(dados.id || '');
    const email = String(dados.email || '').trim().toLowerCase();
    if (!id || !email || !dados.nome || !dados.evento || !dados.etapas) {
        return res.status(400).json({ error: 'Dados obrigatórios da inscrição não informados.' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ error: 'Informe um e-mail válido para receber o comprovante.' });
    }
    try {
        const agendamentos = await getAgendamentos();
        const agendamento = agendamentos.find(item => String(item.id) === id);
        if (!agendamento) return res.status(404).json({ error: 'Inscrição inicial não encontrada.' });

        const etapasParaFinalizar = dados.etapas || agendamento.etapas;
        const erroRegraCronograma = validateScheduleRules(etapasParaFinalizar, SOMENTE_FINSEMANA, DATAS_LIBERADAS, DATAS_BLOQUEADAS, BLOQUEAR_MANHA_FIMDESEMANA);
        if (erroRegraCronograma) return res.status(400).json({ error: erroRegraCronograma });

        const segundaEtapaTeste = {
            ...dados,
            email,
            concluidaEm: new Date().toISOString()
        };
        const jaConcluida = agendamento.inscricaoTesteConcluida === true;

        // Só rascunhos criados com a nova regra são revalidados aqui. Isso
        // preserva inscrições que já estavam em andamento antes da publicação.
        if (!jaConcluida && usesMinimumRestInterval(agendamento)) {
            const conflitoEmInscricoes = agendamentos.some(ex => {
                if (String(ex.id) === id || ehRascunhoUnificado(ex) || !shouldBlockScheduleConflict(ex, PERMITIR_DISPUTA)) {
                    return false;
                }
                return schedulesConflict(etapasParaFinalizar, ex.etapas, MINIMUM_REST_INTERVAL_MINUTES, {
                    compareDifferentLocations: UNIFICAR_ESPACOS,
                    firstLocation: agendamento.local,
                    secondLocation: ex.local
                });
            });
            if (conflitoEmInscricoes) {
                return res.status(409).json({
                    error: 'Mantenha pelo menos 1 hora livre entre este horário e outros agendamentos do espaço.'
                });
            }

            let eventosCalendario;
            try {
                eventosCalendario = await buscarEventosCalendarioParaReserva(etapasParaFinalizar, agendamento.local);
            } catch (error) {
                console.error('[Inscrição unificada] Falha ao revalidar o intervalo no calendário:', error.message);
                return res.status(503).json({
                    error: 'Não foi possível confirmar o intervalo de 1 hora no calendário. Tente novamente.'
                });
            }
            if (scheduleConflictsWithCalendarEvents(etapasParaFinalizar, eventosCalendario, MINIMUM_REST_INTERVAL_MINUTES, {
                compareDifferentLocations: UNIFICAR_ESPACOS,
                firstLocation: agendamento.local,
                excludeRegistrationId: id,
                allowCompetition: PERMITIR_DISPUTA
            })) {
                return res.status(409).json({
                    error: 'O horário deixou de estar disponível. Mantenha pelo menos 1 hora livre entre agendamentos.'
                });
            }
        }

        // O upload já persiste os metadados no Redis. Não substituir essa lista
        // por um payload parcial do navegador, pois isso apagaria arquivos
        // enviados anteriormente quando a finalização fosse repetida.
        const documentosPersistidos = Array.isArray(agendamento.documentos) ? agendamento.documentos : [];
        const documentosRecebidos = Array.isArray(dados.documentos) ? dados.documentos : [];
        const documentosFinais = [...documentosPersistidos];
        const chavesDocumentos = new Set(documentosPersistidos.map(documento =>
            documento.id || documento.blobUrl || documento.pathname
        ).filter(Boolean));
        for (const documento of documentosRecebidos) {
            const chave = documento?.id || documento?.blobUrl || documento?.pathname;
            if (chave && !chavesDocumentos.has(chave)) {
                documentosFinais.push(documento);
                chavesDocumentos.add(chave);
            }
        }

        // A validação da tela não é suficiente: a rota também precisa impedir
        // que uma chamada manual finalize uma inscrição pela metade. Esta
        // validação acontece antes de criar eventos ou enviar qualquer e-mail.
        const validacao = validarInscricaoUnificadaCompleta(dados, agendamento, documentosFinais);
        if (!validacao.valido) {
            return res.status(400).json({
                error: `Inscrição incompleta. Preencha: ${validacao.ausentes.join(', ')}.`
            });
        }

        // A agenda só recebe os eventos quando a inscrição estiver 100% concluída.
        // Isso evita marcar horários apenas porque a primeira etapa foi iniciada.
        if (!jaConcluida && agendamento.calendarSynced !== true) {
            const nomesEtapas = { ensaio: 'Ensaio', montagem: 'Montagem', evento: 'Evento', desmontagem: 'Desmontagem' };
            const calendarId = agendamento.calendarId || CALENDAR_IDS[(agendamento.local || 'teatro').toLowerCase()] || CALENDAR_IDS.teatro;
            for (const [tipo, valores] of Object.entries(dados.etapas)) {
                const itens = Array.isArray(valores) ? valores : [valores];
                for (let index = 0; index < itens.length; index++) {
                    const item = itens[index];
                    if (!item?.data || !item?.horario) continue;
                    const label = itens.length > 1 ? `${nomesEtapas[tipo] || tipo} ${index + 1}` : (nomesEtapas[tipo] || tipo);
                    const eventoCalendario = await createCalendarEvent(
                        `${label}: ${dados.evento}`,
                        '<strong>EM ANÁLISE</strong>',
                        item.data,
                        item.horario,
                        calendarId,
                        agendamento.id
                    );
                    if (!eventoCalendario) {
                        return res.status(502).json({ error: 'A inscrição foi salva, mas não foi possível registrá-la no Google Calendar.' });
                    }
                }
            }
        }

        const atualizada = await updateAgendamento(id, {
            email,
            inscricaoTesteConcluida: true,
            segundaEtapaTeste,
            statusInscricao: 'Validada',
            calendarSynced: true,
            documentos: documentosFinais
        });
        if (!atualizada) return res.status(500).json({ error: 'Não foi possível validar a inscrição.' });

        if (!jaConcluida) {
            const comprovante = criarHtmlComprovanteInscricaoTeste({ ...agendamento, ...dados, email });
            const localConfirmacao = agendamento.localNome
                || (agendamento.local === 'igrejinha' ? 'Igrejinha da UFSC' : 'Teatro Carmen Fossari');
            const notificacaoAdmin = `
            <div style="font-family:sans-serif;max-width:680px;margin:auto;border:1px solid #ddd;border-radius:12px;overflow:hidden;color:#333">
                <div style="background:linear-gradient(135deg,#667eea,#764ba2);padding:24px 30px;text-align:center">
                    <h2 style="margin:0;color:#fff;font-size:19px">Confirmação de inscrição enviada</h2>
                    <p style="margin:6px 0 0;color:rgba(255,255,255,.8);font-size:13px">Notificação administrativa — DAC/UFSC</p>
                </div>
                <div style="padding:28px 30px">
                    <p style="font-size:15px;margin-top:0">A inscrição foi concluída, e o e-mail de confirmação foi enviado ao proponente.</p>
                    <div style="background:#f8f9fb;border:1px solid #e5e7eb;border-radius:8px;padding:16px 18px;margin:0 0 20px">
                        <p style="margin:0 0 6px;font-size:13px;color:#555"><strong>Proponente:</strong> ${escapeHtml(dados.nome || 'N/A')}</p>
                        <p style="margin:0 0 6px;font-size:13px;color:#555"><strong>E-mail:</strong> ${escapeHtml(email)}</p>
                        <p style="margin:0 0 6px;font-size:13px;color:#555"><strong>Telefone:</strong> ${escapeHtml(dados.telefone || agendamento.telefone || 'N/A')}</p>
                        <p style="margin:0 0 6px;font-size:13px;color:#555"><strong>Nome do evento:</strong> ${escapeHtml(dados.evento || agendamento.evento || 'N/A')}</p>
                        <p style="margin:0;font-size:13px;color:#555"><strong>Local:</strong> ${escapeHtml(localConfirmacao)}</p>
                    </div>
                    <p style="font-size:13px;color:#555;line-height:1.6;margin:0">O comprovante completo permanece no e-mail encaminhado ao proponente. A inscrição também foi registrada no sistema e os eventos foram sincronizados com o calendário.</p>
                    <hr style="border:0;border-top:1px solid #eee;margin:24px 0">
                    <p style="font-size:11px;color:#aaa;text-align:center">
                        UFSC — Secretaria de Cultura, Arte e Esporte · Departamento Artístico Cultural (DAC)<br>
                        Rua Desembargador Vitor Lima, 117 — Trindade — CEP 88040-400 — Florianópolis/SC
                    </p>
                </div>
            </div>`;
            const [enviadoProponente, enviadoAdmin] = await Promise.all([
                sendEmail(
                    email,
                    `✅ Inscrição validada: ${dados.evento} — DAC/UFSC`,
                    comprovante
                ),
                sendEmail(
                    'pautas.dac@contato.ufsc.br',
                    `📩 Confirmação enviada: ${dados.evento} — ${dados.nome || ''} — DAC/UFSC`,
                    notificacaoAdmin
                )
            ]);
            if (!enviadoProponente) {
                return res.status(502).json({ error: 'A inscrição foi salva, mas não foi possível enviar o comprovante ao proponente.' });
            }
            if (!enviadoAdmin) {
                console.error('⚠️ [E-mail] Comprovante enviado ao proponente, mas a notificação ao DAC falhou.');
            }
        }
        return res.json({ success: true, validada: true, id });
    } catch (error) {
        console.error('❌ [/api/finalizar-inscricao-teste] erro:', error.message);
        return res.status(500).json({ error: 'Erro interno ao validar a inscrição.' });
    }
});

// Emite um token de curta duração, restrito ao caminho e ao tipo de arquivo
// da inscrição. O navegador envia os bytes diretamente ao Blob privado.
app.post('/api/documentos-teste/upload-token', async (req, res) => {
    if (!blobStorageReady) {
        return res.status(503).json({ error: 'O armazenamento de documentos ainda não está configurado.' });
    }
    try {
        const result = await handleUpload({
            body: req.body,
            request: req,
            token: blobReadWriteToken,
            onBeforeGenerateToken: async (pathname, clientPayload) => {
                let dados;
                try {
                    dados = JSON.parse(clientPayload || '{}');
                } catch {
                    throw new Error('Dados do arquivo inválidos.');
                }

                const id = String(dados.id || '');
                const campo = String(dados.campo || '');
                const nome = String(dados.nome || '');
                const tamanho = Number(dados.tamanho);
                const regra = regrasDocumentosTeste[campo];
                if (!validarComprovanteUploadInscricao(id, dados.uploadCapability)) {
                    throw new Error('A autorização desta inscrição é inválida.');
                }
                if (!regra || !pathnameDocumentoDaInscricaoValido(pathname, id)) {
                    throw new Error('O caminho de destino não é permitido.');
                }
                if (!nome || !Number.isFinite(tamanho) || tamanho <= 0 || tamanho > regra.bytes) {
                    throw new Error('O arquivo excede o limite permitido.');
                }
                const agendamento = (await getAgendamentos()).find(item => String(item.id) === id);
                if (!agendamento || agendamento.inscricaoTeste !== true || agendamento.inscricaoTesteConcluida === true) {
                    throw new Error('Inscrição do modo unificado não encontrada ou já concluída.');
                }

                return {
                    maximumSizeInBytes: regra.bytes,
                    validUntil: Date.now() + 60 * 60 * 1000,
                    addRandomSuffix: false
                };
            }
        });
        return res.status(200).json(result);
    } catch (error) {
        console.error('❌ [/api/documentos-teste/upload-token] erro:', error.message);
        return res.status(400).json({ error: 'Não foi possível autorizar o envio do documento.' });
    }
});

// Confere a existência e os metadados reais dos blobs antes de associá-los
// ao rascunho; o navegador nunca escolhe a URL privada gravada no Redis.
app.post('/api/documentos-teste/registrar', async (req, res) => {
    const id = String(req.body?.id || '');
    if (!id) return res.status(400).json({ error: 'ID da inscrição não informado.' });
    if (!validarComprovanteUploadInscricao(id, req.body?.uploadCapability)) {
        return res.status(403).json({ error: 'A autorização desta inscrição é inválida.' });
    }
    if (!blobStorageReady) {
        return res.status(503).json({ error: 'O armazenamento de documentos ainda não está configurado.' });
    }

    const documentosRecebidos = req.body?.documentos;
    if (!Array.isArray(documentosRecebidos) || documentosRecebidos.length < 1 || documentosRecebidos.length > 30) {
        return res.status(400).json({ error: 'A lista de documentos enviados é inválida.' });
    }

    try {
        const agendamento = (await getAgendamentos()).find(item => String(item.id) === id);
        if (!agendamento || agendamento.inscricaoTeste !== true || agendamento.inscricaoTesteConcluida === true) {
            return res.status(404).json({ error: 'Inscrição do modo unificado não encontrada ou já concluída.' });
        }

        const documentosAtuais = Array.isArray(agendamento.documentos) ? agendamento.documentos : [];
        const caminhosExistentes = new Set(documentosAtuais.map(item => item.pathname).filter(Boolean));
        const caminhosRecebidos = new Set();
        const quantidades = {};
        documentosAtuais.forEach(documento => {
            if (documento?.campo && regrasDocumentosTeste[documento.campo]) {
                quantidades[documento.campo] = (quantidades[documento.campo] || 0) + 1;
            }
        });
        const documentosNovos = [];

        for (const item of documentosRecebidos) {
            const campo = String(item?.campo || '');
            const pathname = String(item?.pathname || '');
            const nome = String(item?.nome || '').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 255);
            const regra = regrasDocumentosTeste[campo];
            if (!regra || !pathnameDocumentoDaInscricaoValido(pathname, id) || !nome) {
                return res.status(400).json({ error: 'Os metadados de um documento não são válidos.' });
            }
            if (caminhosExistentes.has(pathname) || caminhosRecebidos.has(pathname)) continue;

            quantidades[campo] = (quantidades[campo] || 0) + 1;
            if (quantidades[campo] > regra.max) {
                return res.status(400).json({ error: 'A quantidade de arquivos excede o limite deste campo.' });
            }

            let blob;
            try {
                blob = await headBlob(pathname, blobOptions({ access: 'private' }));
            } catch {
                return res.status(400).json({ error: 'Um dos arquivos ainda não foi encontrado no armazenamento. Tente enviá-lo novamente.' });
            }
            if (blob.pathname !== pathname
                || blob.size <= 0
                || blob.size > regra.bytes) {
                return res.status(400).json({ error: 'Um dos arquivos não corresponde aos limites aceitos para este campo.' });
            }

            caminhosRecebidos.add(pathname);
            documentosNovos.push({
                id: randomUUID(),
                pathname: blob.pathname,
                blobUrl: blob.url,
                nome,
                mimeType: blob.contentType,
                tamanho: blob.size,
                campo,
                categoria: String(item.categoria || 'Documentos').trim().slice(0, 120) || 'Documentos',
                enviadoEm: new Date().toISOString()
            });
        }

        if (documentosNovos.length) {
            const documentosAtualizados = [...documentosAtuais, ...documentosNovos];
            const documentosSalvos = await updateAgendamento(id, { documentos: documentosAtualizados });
            if (!documentosSalvos) {
                return res.status(500).json({ error: 'Os arquivos foram enviados, mas não foi possível vinculá-los à inscrição. Tente novamente.' });
            }
        }
        return res.json({ success: true, documentos: documentosNovos });
    } catch (error) {
        console.error('❌ [/api/documentos-teste/registrar] erro:', error.message);
        return res.status(500).json({ error: 'Não foi possível registrar os documentos enviados.' });
    }
});

// Compatibilidade com clientes anteriores; também exige a prova da inscrição.
app.post('/api/documentos-teste/upload', uploadDocumentosTeste.array('arquivos', 30), async (req, res) => {
    const id = String(req.body?.id || '');
    if (!id) return res.status(400).json({ error: 'ID da inscrição não informado.' });
    if (!validarComprovanteUploadInscricao(id, req.body?.uploadCapability)) {
        return res.status(403).json({ error: 'A autorização desta inscrição é inválida.' });
    }
    try {
        const agendamentos = await getAgendamentos();
        const agendamento = agendamentos.find(item => String(item.id) === id);
        if (!agendamento || agendamento.inscricaoTeste !== true || agendamento.inscricaoTesteConcluida === true) {
            return res.status(404).json({ error: 'Inscrição do modo unificado não encontrada.' });
        }
        if (!blobStorageReady) {
            return res.status(503).json({ error: 'O armazenamento de documentos ainda não está configurado.' });
        }
        let metadata;
        try {
            metadata = JSON.parse(req.body?.metadata || '[]');
        } catch {
            return res.status(400).json({ error: 'Metadados dos documentos inválidos.' });
        }
        if (!Array.isArray(metadata) || metadata.length !== (req.files || []).length) {
            return res.status(400).json({ error: 'A lista de documentos não corresponde aos arquivos enviados.' });
        }
        const documentosAtuais = Array.isArray(agendamento.documentos) ? agendamento.documentos : [];
        const quantidades = {};
        documentosAtuais.forEach(documento => {
            if (documento?.campo && regrasDocumentosTeste[documento.campo]) {
                quantidades[documento.campo] = (quantidades[documento.campo] || 0) + 1;
            }
        });
        for (let index = 0; index < (req.files || []).length; index++) {
            const file = req.files[index];
            const campo = String(metadata[index]?.campo || '');
            const regra = regrasDocumentosTeste[campo];
            if (!regra) return res.status(400).json({ error: 'Campo de documento não permitido.' });
            quantidades[campo] = (quantidades[campo] || 0) + 1;
            if (quantidades[campo] > regra.max || file.size > regra.bytes) {
                return res.status(400).json({ error: `Limite excedido para ${metadata[index]?.categoria || 'este documento'}.` });
            }
        }
        const arquivos = [];
        for (let index = 0; index < (req.files || []).length; index++) {
            const file = req.files[index];
            const info = metadata[index] || {};
            const nomeSeguro = nomeArquivoSeguro(file.originalname);
            const pathname = `inscricoes/${id}/${randomUUID()}-${nomeSeguro}`;
            const uploaded = await putBlob(pathname, file.buffer, blobOptions({
                access: 'private',
                addRandomSuffix: false,
                contentType: file.mimetype,
                multipart: file.size > 50 * 1024 * 1024
            }));
            arquivos.push({
                id: randomUUID(),
                pathname: uploaded.pathname,
                blobUrl: uploaded.url,
                nome: file.originalname,
                mimeType: file.mimetype,
                tamanho: file.size,
                campo: info.campo || '',
                categoria: info.categoria || 'Documentos',
                enviadoEm: new Date().toISOString()
            });
        }
        if (arquivos.length) {
            const documentosAtualizados = [...documentosAtuais, ...arquivos];
            const documentosSalvos = await updateAgendamento(id, { documentos: documentosAtualizados });
            if (!documentosSalvos) {
                await Promise.all(arquivos.map(documento =>
                    deleteBlob(documento.blobUrl, blobOptions()).catch(() => null)
                ));
                return res.status(500).json({ error: 'Os arquivos foram enviados, mas não foi possível salvar os documentos da inscrição.' });
            }
        }
        res.json({ success: true, documentos: arquivos });
    } catch (error) {
        console.error('❌ [/api/documentos-teste/upload] erro:', error.message);
        if (/access denied|valid token/i.test(error.message || '')) {
            return res.status(503).json({
                error: 'O token do Vercel Blob foi recusado. Configure o Read-Write Token da loja correta em BLOB_READ_WRITE_TOKEN.'
            });
        }
        res.status(500).json({ error: 'Não foi possível armazenar os documentos.' });
    }
});

app.get('/api/admin/inscricoes/:id/documentos', async (req, res) => {
    try {
        const agendamento = (await getAgendamentos()).find(item => String(item.id) === String(req.params.id));
        if (!agendamento) return res.status(404).json({ error: 'Inscrição não encontrada.' });
        res.json({ documentos: agendamento.documentos || [] });
    } catch (error) {
        res.status(500).json({ error: 'Não foi possível carregar os documentos.' });
    }
});

function nomeSeguroParaZip(value, fallback) {
    const nome = String(value || fallback)
        .normalize('NFKC')
        .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/^\.+|\.+$/g, '');
    return (nome || fallback).slice(0, 180);
}

async function streamParaBuffer(stream) {
    const chunks = [];
    for await (const chunk of Readable.fromWeb(stream)) {
        chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
}

function normalizarTextoDocumentoForms(value) {
    return String(value || '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '');
}

function extrairReferenciasDrive(value) {
    const referencias = [];
    const urls = String(value || '').match(/https?:\/\/[^\s,;]+/gi) || [];
    for (const urlTexto of urls) {
        try {
            const url = new URL(urlTexto.replace(/[)\]}>.,;]+$/g, ''));
            const idPorCaminho = url.pathname.match(/\/d\/([a-zA-Z0-9_-]+)/)?.[1];
            const idPorQuery = url.searchParams.get('id');
            const fileId = idPorCaminho || idPorQuery;
            if (!fileId || referencias.some(item => item.fileId === fileId)) continue;
            if (url.hostname !== 'google.com' && !url.hostname.endsWith('.google.com')) continue;
            referencias.push({ fileId });
        } catch {
            // Células do Forms podem conter texto misturado com links.
        }
    }
    return referencias;
}

function categoriaDocumentoForms(header) {
    const titulo = normalizarTextoDocumentoForms(header);
    if (titulo.includes('curricul')) return { campo: 'formsCurriculo', categoria: 'Pessoa Física — Currículo' };
    if (titulo.includes('documento') && (titulo.includes('oficial') || titulo.includes('identidade') || titulo.includes('cpf') || titulo.includes('rg'))) {
        return { campo: 'formsDocumentoOficial', categoria: 'Pessoa Física — Documento oficial' };
    }
    if (titulo.includes('portfolio')) return { campo: 'formsPortfolio', categoria: 'Pessoa Jurídica — Portfólio' };
    if (titulo.includes('contrato')) return { campo: 'formsContrato', categoria: 'Pessoa Jurídica — Contrato' };
    if (titulo.includes('representante')) return { campo: 'formsDocumentoRepresentante', categoria: 'Pessoa Jurídica — Documento do representante' };
    if (titulo.includes('cnpj')) return { campo: 'formsDocumentoCnpj', categoria: 'Pessoa Jurídica — Documento do CNPJ' };
    if (titulo.includes('vinculo') || titulo.includes('ufsc')) return { campo: 'formsComprovanteVinculo', categoria: 'Pessoa Jurídica — Comprovante de vínculo UFSC' };
    if (titulo.includes('ficha tecnica')) return { campo: 'formsFichaTecnica', categoria: 'Proposta — Ficha técnica' };
    if (titulo.includes('video') || titulo.includes('foto')) return { campo: 'formsLinksVideo', categoria: 'Proposta — Links de vídeo/fotos' };
    return { campo: 'formsDocumento', categoria: 'Proposta — Outros documentos' };
}

async function sincronizarDocumentosForms(agendamento, headers, valores) {
    if (!blobStorageReady || !googleAuthClient || !agendamento?.id) return;
    const documentosAtuais = Array.isArray(agendamento.documentos) ? agendamento.documentos : [];
    const referencias = [];
    headers.forEach((header, index) => {
        extrairReferenciasDrive(valores[index]).forEach(referencia => {
            referencias.push({
                ...referencia,
                ...categoriaDocumentoForms(header),
                header: String(header || '').trim()
            });
        });
    });
    const referenciasUnicas = referencias.filter((referencia, index, lista) =>
        lista.findIndex(item => item.fileId === referencia.fileId) === index
    );
    const novasReferencias = referenciasUnicas.filter(referencia =>
        !documentosAtuais.some(documento =>
            documento.driveFileId === referencia.fileId || documento.sourceFileId === referencia.fileId
        )
    );
    if (!novasReferencias.length) return;

    const arquivosNovos = [];
    const blobsCriados = [];
    try {
        for (const referencia of novasReferencias) {
            const metadataResponse = await drive.files.get({
                auth: googleAuthClient,
                fileId: referencia.fileId,
                fields: 'id,name,mimeType,size,modifiedTime',
                supportsAllDrives: true
            });
            const metadata = metadataResponse.data || {};
            const nomeOriginal = metadata.name || `documento-${referencia.fileId}`;
            const nomeSeguro = nomeSeguroParaZip(nomeOriginal, 'documento');
            const mediaResponse = await drive.files.get(
                { auth: googleAuthClient, fileId: referencia.fileId, alt: 'media', supportsAllDrives: true },
                { responseType: 'stream' }
            );
            const pathname = `inscricoes/${agendamento.id}/forms-${referencia.fileId}-${nomeSeguro}`;
            const uploaded = await putBlob(pathname, mediaResponse.data, blobOptions({
                access: 'private',
                addRandomSuffix: false,
                contentType: metadata.mimeType || 'application/octet-stream',
                multipart: Number(metadata.size || 0) > 50 * 1024 * 1024
            }));
            blobsCriados.push(uploaded.url);
            arquivosNovos.push({
                id: randomUUID(),
                pathname: uploaded.pathname,
                blobUrl: uploaded.url,
                nome: nomeOriginal,
                mimeType: metadata.mimeType || 'application/octet-stream',
                tamanho: Number(metadata.size) || 0,
                campo: referencia.campo,
                categoria: referencia.categoria,
                origem: 'google-forms',
                driveFileId: referencia.fileId,
                colunaForms: referencia.header,
                enviadoEm: new Date().toISOString()
            });
        }

        const documentosAtualizados = [...documentosAtuais, ...arquivosNovos];
        if (!await updateAgendamento(agendamento.id, { documentos: documentosAtualizados })) {
            throw new Error('Não foi possível salvar os metadados dos documentos no Redis.');
        }
        agendamento.documentos = documentosAtualizados;
        console.log(`✅ [Forms/Documentos] ${arquivosNovos.length} arquivo(s) sincronizado(s) para ${agendamento.id}.`);
    } catch (error) {
        await Promise.all(blobsCriados.map(url => deleteBlob(url, blobOptions()).catch(() => null)));
        console.warn(`⚠️ [Forms/Documentos] Não foi possível sincronizar documentos de ${agendamento.id}:`, error.message);
    }
}

app.get('/api/admin/inscricoes/:id/documentos.zip', async (req, res) => {
    try {
        if (!blobStorageReady) return res.status(503).json({ error: 'O armazenamento de documentos ainda não está configurado.' });
        const agendamento = (await getAgendamentos()).find(item => String(item.id) === String(req.params.id));
        if (!agendamento) return res.status(404).json({ error: 'Inscrição não encontrada.' });

        const documentos = Array.isArray(agendamento.documentos) ? agendamento.documentos : [];
        if (!documentos.length) return res.status(404).json({ error: 'Esta inscrição não possui documentos.' });

        const zip = new AdmZip();
        const nomesUsados = new Map();
        for (const documento of documentos) {
            const blobUrl = documento.blobUrl || documento.url;
            if (!blobUrl) throw new Error('Documento sem referência de armazenamento.');

            const resultado = await getBlob(blobUrl, blobOptions({ access: 'private', useCache: false }));
            if (resultado.statusCode !== 200 || !resultado.stream) {
                throw new Error('Arquivo removido ou indisponível.');
            }

            const nomeBase = nomeSeguroParaZip(documento.nome, 'documento');
            const chaveNome = nomeBase;
            const ocorrencias = (nomesUsados.get(chaveNome) || 0) + 1;
            nomesUsados.set(chaveNome, ocorrencias);
            const extensao = ocorrencias > 1 ? `_${ocorrencias}` : '';
            const ponto = nomeBase.lastIndexOf('.');
            const nomeArquivo = ponto > 0
                ? `${nomeBase.slice(0, ponto)}${extensao}${nomeBase.slice(ponto)}`
                : `${nomeBase}${extensao}`;

            zip.addFile(nomeArquivo, await streamParaBuffer(resultado.stream));
        }

        const conteudoZip = zip.toBuffer();
        const nomeZip = `${nomeSeguroParaZip(agendamento.evento, 'inscricao')}_documentos.zip`;
        res.set({
            'Content-Type': 'application/zip',
            'Content-Disposition': `attachment; filename="${encodeURIComponent(nomeZip)}"`,
            'Content-Length': String(conteudoZip.length),
            'Cache-Control': 'private, no-store'
        });
        res.send(conteudoZip);
    } catch (error) {
        console.error('❌ [/api/admin/inscricoes/:id/documentos.zip] erro:', error.message);
        res.status(500).json({ error: 'Não foi possível preparar o ZIP dos documentos.' });
    }
});

app.get('/api/admin/documentos/:id/:documentoId', async (req, res) => {
    try {
        if (!blobStorageReady) return res.status(503).send('O armazenamento de documentos ainda não está configurado.');
        const agendamento = (await getAgendamentos()).find(item => String(item.id) === String(req.params.id));
        const documento = agendamento?.documentos?.find(item => String(item.id) === String(req.params.documentoId));
        if (!documento) return res.status(404).send('Documento não encontrado.');
        const blobUrl = documento.blobUrl || documento.url;
        if (!blobUrl) return res.status(404).send('Documento sem referência de armazenamento.');
        const resultado = await getBlob(blobUrl, blobOptions({ access: 'private', useCache: false }));
        if (resultado.statusCode !== 200 || !resultado.stream) return res.status(404).send('Arquivo removido ou indisponível.');
        res.set('Content-Type', documento.mimeType || resultado.blob.contentType || 'application/octet-stream');
        res.set('Content-Disposition', `inline; filename="${encodeURIComponent(documento.nome || 'documento')}"`);
        Readable.fromWeb(resultado.stream).pipe(res);
    } catch (error) {
        console.error('❌ [/api/admin/documentos] erro:', error.message);
        res.status(500).send('Não foi possível abrir o documento.');
    }
});

app.delete('/api/admin/inscricoes/:id/documentos/:documentoId', async (req, res) => {
    try {
        if (!blobStorageReady) return res.status(503).json({ error: 'O armazenamento de documentos ainda não está configurado.' });
        const agendamento = (await getAgendamentos()).find(item => String(item.id) === String(req.params.id));
        const documento = agendamento?.documentos?.find(item => String(item.id) === String(req.params.documentoId));
        if (!agendamento || !documento) return res.status(404).json({ error: 'Documento não encontrado.' });
        const blobUrl = documento.blobUrl || documento.url;
        if (!blobUrl) return res.status(404).json({ error: 'Documento sem referência de armazenamento.' });
        await deleteBlob(blobUrl, blobOptions());
        await updateAgendamento(req.params.id, {
            documentos: agendamento.documentos.filter(item => String(item.id) !== String(req.params.documentoId))
        });
        res.json({ success: true });
    } catch (error) {
        console.error('❌ [/api/admin/inscricoes/:id/documentos] erro:', error.message);
        res.status(500).json({ error: 'Não foi possível excluir o documento.' });
    }
});

app.get('/', async (req, res) => {
    const configs = await getConfigs('GET /');
    const paginaPrincipal = configs.modoInscricao === 'unificado' ? 'index-teste.html' : 'index.html';
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    const html = await fs.promises.readFile(path.join(__dirname, paginaPrincipal), 'utf8');
    res.send(prepararPaginaInicial(html, configs));
});
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'admin.html')));
app.get('/avaliador', (req, res) => res.sendFile(path.join(__dirname, 'avaliador.html')));
app.get('/termo', (req, res) => res.sendFile(path.join(__dirname, 'termo.html')));
app.get('/registro-atividades', (req, res) => res.sendFile(path.join(__dirname, 'registro-atividades.html')));

app.get('/api/registro-atividades/:id', async (req, res) => {
    try {
        const id = String(req.params.id || '');
        const inscricao = await buscarInscricaoParaRegistroAtividades(id);
        if (!inscricao) return res.status(404).json({ error: 'Inscrição não encontrada.' });

        const salvo = await obterRegistroAtividadesSalvo(id, inscricao);
        const eventosBase = obterEventosRegistroAtividades(inscricao);
        const eventos = eventosBase.map(evento => {
            const salvoEvento = salvo?.eventos?.find(item => String(item.id) === String(evento.id));
            return {
                ...evento,
                totalPublico: salvoEvento?.totalPublico ?? ''
            };
        });
        const arquivos = Array.isArray(salvo?.arquivos)
            ? salvo.arquivos.map(arquivo => ({
                id: arquivo.id,
                nome: arquivo.nome,
                mimeType: arquivo.mimeType,
                tamanho: arquivo.tamanho,
                enviadoEm: arquivo.enviadoEm,
                downloadUrl: `/api/registro-atividades/${encodeURIComponent(id)}/arquivo/${encodeURIComponent(arquivo.id)}`
            }))
            : [];

        res.json({
            id,
            nome: inscricao.nome || inscricao.termoDados?.nomeCompleto || '',
            email: inscricao.email || inscricao.termoDados?.email || '',
            evento: inscricao.evento || inscricao.termoDados?.nomeEvento || '',
            localNome: inscricao.localNome
                || (inscricao.local === 'igrejinha' ? 'Igrejinha da UFSC' : 'Teatro Carmen Fossari'),
            eventos,
            registro: salvo ? {
                enviadoEm: salvo.enviadoEm || null,
                enviadoPara: salvo.enviadoPara || null,
                prazo: salvo.prazo || null,
                concluido: salvo.concluido === true,
                concluidoEm: salvo.concluidoEm || null,
                autores: salvo.autores || '',
                observacao: salvo.observacao || '',
                sugestao: salvo.sugestao || '',
                eventos,
                arquivos
            } : null
        });
    } catch (error) {
        console.error('❌ [/api/registro-atividades/:id] erro:', error.message);
        res.status(500).json({ error: 'Não foi possível carregar o registro de atividades.' });
    }
});

app.get('/api/registro-atividades/:id/arquivo/:arquivoId', async (req, res) => {
    try {
        if (!blobStorageReady) return res.status(503).send('O armazenamento de documentos não está configurado.');
        const id = String(req.params.id || '');
        const inscricao = await buscarInscricaoParaRegistroAtividades(id);
        if (!inscricao) return res.status(404).send('Inscrição não encontrada.');
        const salvo = await obterRegistroAtividadesSalvo(id, inscricao);
        const arquivo = salvo?.arquivos?.find(item => String(item.id) === String(req.params.arquivoId));
        const blobUrl = arquivo?.blobUrl || arquivo?.url;
        if (!blobUrl) return res.status(404).send('Registro não encontrado.');

        const resultado = await getBlob(blobUrl, blobOptions({ access: 'private', useCache: false }));
        if (resultado.statusCode !== 200 || !resultado.stream) {
            return res.status(404).send('Arquivo removido ou indisponível.');
        }
        const conteudo = await streamParaBuffer(resultado.stream);
        res.set({
            'Content-Type': arquivo.mimeType || 'application/octet-stream',
            'Content-Disposition': `attachment; filename="${nomeSeguroParaZip(arquivo.nome, 'registro')}"`,
            'Content-Length': String(conteudo.length),
            'Cache-Control': 'private, no-store'
        });
        res.send(conteudo);
    } catch (error) {
        console.error('❌ [/api/registro-atividades/:id/arquivo] erro:', error.message);
        res.status(500).send('Não foi possível baixar o registro.');
    }
});

app.get('/api/registro-atividades/:id/arquivos.zip', async (req, res) => {
    try {
        if (!blobStorageReady) return res.status(503).json({ error: 'O armazenamento de registros não está configurado.' });
        const id = String(req.params.id || '');
        const inscricao = await buscarInscricaoParaRegistroAtividades(id);
        if (!inscricao) return res.status(404).json({ error: 'Inscrição não encontrada.' });
        const salvo = await obterRegistroAtividadesSalvo(id, inscricao);
        const arquivos = Array.isArray(salvo?.arquivos) ? salvo.arquivos : [];
        if (!arquivos.length) return res.status(404).json({ error: 'Este registro não possui arquivos.' });

        const zip = new AdmZip();
        const nomesUsados = new Map();
        for (const arquivo of arquivos) {
            const blobUrl = arquivo.blobUrl || arquivo.url;
            if (!blobUrl) throw new Error('Arquivo sem referência de armazenamento.');

            const resultado = await getBlob(blobUrl, blobOptions({ access: 'private', useCache: false }));
            if (resultado.statusCode !== 200 || !resultado.stream) {
                throw new Error('Arquivo removido ou indisponível.');
            }

            const nomeBase = nomeSeguroParaZip(arquivo.nome, 'registro');
            const ocorrencias = (nomesUsados.get(nomeBase) || 0) + 1;
            nomesUsados.set(nomeBase, ocorrencias);
            const sufixo = ocorrencias > 1 ? `_${ocorrencias}` : '';
            const ponto = nomeBase.lastIndexOf('.');
            const nomeArquivo = ponto > 0
                ? `${nomeBase.slice(0, ponto)}${sufixo}${nomeBase.slice(ponto)}`
                : `${nomeBase}${sufixo}`;

            zip.addFile(nomeArquivo, await streamParaBuffer(resultado.stream));
        }

        const conteudoZip = zip.toBuffer();
        const nomeEvento = nomeSeguroParaZip(inscricao.evento || 'registro-atividades', 'registro-atividades');
        res.set({
            'Content-Type': 'application/zip',
            'Content-Disposition': `attachment; filename="${encodeURIComponent(`${nomeEvento}_registros.zip`)}"`,
            'Content-Length': String(conteudoZip.length),
            'Cache-Control': 'private, no-store'
        });
        res.send(conteudoZip);
    } catch (error) {
        console.error('❌ [/api/registro-atividades/:id/arquivos.zip] erro:', error.message);
        res.status(500).json({ error: 'Não foi possível preparar o ZIP dos registros.' });
    }
});

app.post('/api/admin/enviar-registro-atividades', async (req, res) => {
    if (!ENVIO_MANUAL_LEGADO_ATIVIDADES_HABILITADO) {
        return res.status(410).json({
            error: 'O envio manual legado de atividades está desativado. O envio automático pelo cron permanece ativo.'
        });
    }

    const { id, baseUrl } = req.body || {};
    const idNormalizado = String(id || '').trim();
    const apiKey = limparConfiguracaoBrevo(process.env.BREVO_API_KEY);
    const senderEmail = obterRemetenteBrevo();
    if (!idNormalizado) return res.status(400).json({ error: 'Inscrição não informada.' });
    if (!apiKey) return res.status(500).json({ error: 'Serviço de e-mail não configurado.' });

    try {
        const inscricao = await buscarInscricaoParaRegistroAtividades(idNormalizado);
        if (!inscricao) return res.status(404).json({ error: 'Inscrição não encontrada.' });
        const email = String(inscricao.email || inscricao.termoDados?.email || '').trim().toLowerCase();
        if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            return res.status(400).json({ error: 'Esta inscrição não possui um e-mail válido.' });
        }

        const origin = obterOrigemPublicaTermo(req, baseUrl);
        if (!origin) {
            return res.status(400).json({
                error: 'O envio precisa ser feito pela aplicação publicada. O endereço de preview do Replit não pode ser usado no link enviado.'
            });
        }
        const link = `${origin}/registro-atividades?id=${encodeURIComponent(idNormalizado)}`;
        const nome = inscricao.nome || inscricao.termoDados?.nomeCompleto || 'Proponente';
        const evento = inscricao.evento || inscricao.termoDados?.nomeEvento || 'Seu evento';
        const prazo = formatarDataBrasileiraServidor(
            adicionarDiasCorridosServidor(new Date(), ATIVIDADES_PRAZO_DIAS_CORRIDOS)
        );
        const ultimoEvento = obterFimDoUltimoEvento(inscricao);
        const nomeSeguro = escapeHtml(nome);
        const eventoSeguro = escapeHtml(evento);
        const emailSeguro = escapeHtml(email);

        const htmlProponente = criarHtmlLinkRegistroAtividadesAutomatico({
            nome,
            evento,
            prazo,
            link,
            ultimoEvento
        });
        const textProponente = [
            `Olá, ${nome}!`,
            '',
            'Conforme previsto no item 13.1.9 do Edital de Ocupação dos Espaços do DAC,',
            `solicitamos, por gentileza, o envio de informações complementares sobre a realização do evento ${evento} no DAC,`,
            'para fins de elaboração do relatório das atividades realizadas, incluindo dados como número total de público,',
            'registros fotográficos, ocorrências, sugestões e demais observações.',
            '',
            'As informações deverão ser encaminhadas por meio do preenchimento do formulário disponível no link abaixo:',
            link,
            '',
            `Pedimos que o formulário seja preenchido até o dia ${prazo}.`,
            '',
            'Permanecemos à disposição para quaisquer esclarecimentos e agradecemos, desde já, pela colaboração.',
            '',
            'Atenciosamente,',
            '',
            'Comissão de Pauta',
            'Departamento Artístico Cultural',
            'Secretaria de Cultura, Arte e Esporte',
            'Universidade Federal de Santa Catarina',
            '',
            'Dúvidas: pautas.dac@contato.ufsc.br.'
        ].join('\n');

        await axios.post('https://api.brevo.com/v3/smtp/email', {
            sender: { name: BREVO_SENDER_NAME, email: senderEmail },
            to: [{ email, name: nome }],
            replyTo: { email: BREVO_REPLY_TO, name: BREVO_SENDER_NAME },
            subject: `Registro de atividades — ${evento} — DAC/UFSC`,
            htmlContent: htmlProponente,
            textContent: textProponente
        }, { headers: { 'api-key': apiKey, 'Content-Type': 'application/json' } });

        let dacEmailSent = true;
        const htmlDac = `
        <div style="font-family:sans-serif;max-width:650px;margin:auto;border:1px solid #ddd;border-radius:12px;overflow:hidden;color:#333">
            <div style="background:linear-gradient(135deg,#667eea,#764ba2);padding:24px 28px">
                <h2 style="margin:0;color:#fff;font-size:19px">Registro de atividades enviado</h2>
                <p style="margin:6px 0 0;color:rgba(255,255,255,.85);font-size:13px">Notificação administrativa — DAC/UFSC</p>
            </div>
            <div style="padding:26px 28px">
                <p style="font-size:15px">O Registro de atividades foi enviado ao e-mail do proponente.</p>
                <div style="background:#f8f9fb;border:1px solid #e5e7eb;border-radius:8px;padding:16px 18px;margin:20px 0">
                    <p style="margin:0 0 8px;font-size:13px"><strong>Proponente:</strong> ${nomeSeguro}</p>
                    <p style="margin:0 0 8px;font-size:13px"><strong>E-mail:</strong> ${emailSeguro}</p>
                    <p style="margin:0;font-size:13px"><strong>Evento:</strong> ${eventoSeguro}</p>
                </div>
                <p style="font-size:13px;color:#666">O link enviado foi gerado pelo sistema interno do DAC.</p>
            </div>
        </div>`;
        try {
            await axios.post('https://api.brevo.com/v3/smtp/email', {
                sender: { name: BREVO_SENDER_NAME, email: senderEmail },
                to: [{ email: BREVO_REPLY_TO, name: 'DAC - UFSC' }],
                replyTo: { email: BREVO_REPLY_TO, name: BREVO_SENDER_NAME },
                subject: `Registro de atividades enviado — ${evento} — ${nome}`,
                htmlContent: htmlDac,
                textContent: `O Registro de atividades foi enviado ao e-mail do proponente.\n\nProponente: ${nome}\nE-mail: ${email}\nEvento: ${evento}`
            }, { headers: { 'api-key': apiKey, 'Content-Type': 'application/json' } });
        } catch (error) {
            dacEmailSent = false;
            console.error(`❌ [Atividades] Formulário enviado, mas falhou a confirmação ao DAC sobre ${email}:`, error.response?.data || error.message);
        }

        const anterior = await obterRegistroAtividadesSalvo(idNormalizado, inscricao) || {};
        const salvo = await salvarRegistroAtividades(idNormalizado, inscricao, {
            ...anterior,
            enviadoEm: new Date().toISOString(),
            enviadoPara: email,
            prazo,
            link,
            concluido: anterior.concluido === true,
            dacEmailSent
        });
        if (!salvo) return res.status(500).json({ error: 'O e-mail foi enviado, mas não foi possível salvar o status do registro.' });

        console.log(`✅ [Atividades] Registro enviado para ${email}; confirmação administrativa: ${dacEmailSent ? 'enviada' : 'falhou'}`);
        res.json({ success: true, enviados: 1, dacEmailSent });
    } catch (error) {
        console.error(`❌ [Atividades] Erro ao enviar registro para ${idNormalizado}:`, error.response?.data || error.message);
        res.status(500).json({ error: error.response?.data?.message || 'Não foi possível enviar o registro de atividades.' });
    }
});

app.post('/api/registro-atividades', uploadRegistrosAtividades.array('registros', 5), async (req, res) => {
    const id = String(req.body?.id || '').trim();
    const files = Array.isArray(req.files) ? req.files : [];
    const removerArquivos = [];
    try {
        const inscricao = await buscarInscricaoParaRegistroAtividades(id);
        if (!inscricao) return res.status(404).json({ error: 'Inscrição não encontrada.' });
        const anterior = await obterRegistroAtividadesSalvo(id, inscricao) || {};
        if (anterior.concluido === true) {
            return res.status(409).json({ error: 'Este registro de atividades já foi enviado.' });
        }

        const autores = String(req.body?.autores || '').trim();
        const observacao = String(req.body?.observacao || '').trim();
        const sugestao = String(req.body?.sugestao || '').trim();
        if (!autores) return res.status(400).json({ error: 'Informe o nome dos autores dos registros.' });

        let eventosRecebidos = [];
        try {
            eventosRecebidos = JSON.parse(String(req.body?.eventos || '[]'));
        } catch {
            return res.status(400).json({ error: 'Os dados dos eventos são inválidos.' });
        }
        if (!Array.isArray(eventosRecebidos)) {
            return res.status(400).json({ error: 'Os dados dos eventos são inválidos.' });
        }
        const eventosBase = obterEventosRegistroAtividades(inscricao);
        const eventos = eventosBase.map((evento, index) => {
            const recebido = eventosRecebidos[index] || {};
            const totalPublico = String(recebido.totalPublico ?? '').trim();
            if (!totalPublico || !/^\d+$/.test(totalPublico)) {
                throw new Error(`Informe o total de público para ${evento.label}.`);
            }
            return { ...evento, totalPublico: Number(totalPublico) };
        });

        if (!blobStorageReady && files.length) {
            return res.status(503).json({ error: 'O armazenamento de registros ainda não está configurado.' });
        }
        const arquivos = [];
        for (const file of files) {
            const nomeSeguro = String(file.originalname || 'registro')
                .replace(/[^a-zA-Z0-9._-]+/g, '_').slice(-150) || 'registro';
            const pathname = `registros-atividades/${id.replace(/[^a-zA-Z0-9._-]/g, '_')}/${randomUUID()}-${nomeSeguro}`;
            const uploaded = await putBlob(pathname, file.buffer, blobOptions({
                access: 'private',
                addRandomSuffix: false,
                contentType: file.mimetype || 'application/octet-stream',
                multipart: file.size > 50 * 1024 * 1024
            }));
            removerArquivos.push(uploaded.url);
            arquivos.push({
                id: randomUUID(),
                pathname: uploaded.pathname,
                blobUrl: uploaded.url,
                nome: file.originalname || nomeSeguro,
                mimeType: file.mimetype || 'application/octet-stream',
                tamanho: file.size,
                enviadoEm: new Date().toISOString()
            });
        }

        const registro = {
            ...anterior,
            concluido: true,
            concluidoEm: new Date().toISOString(),
            autores,
            observacao,
            sugestao,
            eventos,
            arquivos,
            enviadoEm: anterior.enviadoEm || null,
            enviadoPara: anterior.enviadoPara || inscricao.email || null
        };
        const nome = inscricao.nome || inscricao.termoDados?.nomeCompleto || 'Proponente';
        const email = inscricao.email || inscricao.termoDados?.email || 'não informado';
        const evento = inscricao.evento || inscricao.termoDados?.nomeEvento || 'Evento';
        const local = inscricao.localNome
            || (inscricao.local === 'igrejinha' ? 'Igrejinha da UFSC' : 'Teatro Carmen Fossari');
        let activityReportPdf = null;
        try {
            activityReportPdf = await generateActivityReportPdf({
                nome,
                email,
                evento,
                local,
                concluidoEm: registro.concluidoEm,
                autores,
                observacao,
                sugestao,
                eventos,
                arquivos: arquivos.map(arquivo => arquivo.nome)
            });
        } catch (pdfError) {
            console.error('❌ [Atividades] Não foi possível gerar o PDF do registro:', pdfError.message);
        }
        const safeEventName = String(evento)
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .replace(/[^a-zA-Z0-9_-]+/g, '_')
            .replace(/^_+|_+$/g, '')
            .slice(0, 80) || 'evento';
        const activityReportFilename = `Registro_atividades_${safeEventName}.pdf`;
        const salvo = await salvarRegistroAtividades(id, inscricao, registro);
        if (!salvo) throw new Error('Não foi possível salvar o registro no Redis.');

        const eventosHtml = eventos.map(item => `
            <li><strong>${escapeHtml(item.label || 'Evento')}:</strong>
                ${escapeHtml(item.data || 'Data não informada')}
                ${item.horario ? ` · ${escapeHtml(item.horario)}` : ''}
                — total de público: ${escapeHtml(item.totalPublico)}
            </li>`).join('');
        const arquivosHtml = arquivos.length
            ? `<ul>${arquivos.map(arquivo => `<li>${escapeHtml(arquivo.nome)}</li>`).join('')}</ul>`
            : '<p>Nenhum arquivo foi anexado.</p>';
        const htmlDac = `
        <div style="font-family:sans-serif;max-width:680px;margin:auto;border:1px solid #ddd;border-radius:12px;overflow:hidden;color:#333">
            <div style="background:linear-gradient(135deg,#667eea,#764ba2);padding:24px 28px">
                <h2 style="margin:0;color:#fff;font-size:19px">Registro de atividades preenchido</h2>
                <p style="margin:6px 0 0;color:rgba(255,255,255,.85);font-size:13px">Notificação administrativa — DAC/UFSC</p>
            </div>
            <div style="padding:26px 28px;font-size:14px;line-height:1.6">
                <p>O proponente preencheu e enviou o Registro de atividades.</p>
                <div style="background:#f8f9fb;border:1px solid #e5e7eb;border-radius:8px;padding:16px 18px;margin:20px 0">
                    <p style="margin:0 0 8px"><strong>Proponente:</strong> ${escapeHtml(nome)}</p>
                    <p style="margin:0 0 8px"><strong>E-mail:</strong> ${escapeHtml(email)}</p>
                    <p style="margin:0 0 8px"><strong>Local:</strong> ${escapeHtml(local)}</p>
                    <p style="margin:0"><strong>Evento:</strong> ${escapeHtml(evento)}</p>
                </div>
                <h3 style="color:#5b347f;font-size:15px">Datas, horários e público</h3>
                <ul>${eventosHtml}</ul>
                <h3 style="color:#5b347f;font-size:15px">Autor dos registros</h3>
                <p>${escapeHtml(autores)}</p>
                <h3 style="color:#5b347f;font-size:15px">Observação</h3>
                <p>${escapeHtml(observacao || 'Não informado')}</p>
                <h3 style="color:#5b347f;font-size:15px">Sugestão</h3>
                <p>${escapeHtml(sugestao || 'Não informado')}</p>
                <h3 style="color:#5b347f;font-size:15px">Arquivos enviados</h3>
                ${arquivosHtml}
                ${activityReportPdf
                    ? '<p>O relatório completo também está anexado em PDF.</p>'
                    : '<p>O PDF não pôde ser gerado; o registro permanece disponível no painel administrativo.</p>'}
            </div>
        </div>`;
        const dacEmailResult = await sendEmail(
            ATIVIDADES_CONFIRMACAO_DAC_EMAIL,
            `Registro de atividades preenchido — ${evento} — ${nome}`,
            htmlDac,
            activityReportPdf ? [{
                name: activityReportFilename,
                content: activityReportPdf.toString('base64')
            }] : []
        );
        const dacEmailSent = Boolean(dacEmailResult);
        if (!dacEmailSent) {
            console.error(`❌ [Atividades] Registro salvo, mas não foi possível avisar o DAC sobre ${email}.`);
        }
        registro.dacEmailSent = dacEmailSent;
        registro.dacPdfAttached = Boolean(activityReportPdf && dacEmailSent);
        await salvarRegistroAtividades(id, inscricao, registro);

        console.log(`✅ [Atividades] Registro preenchido recebido para ${inscricao.email || id}; confirmação ao DAC: ${dacEmailSent ? 'enviada' : 'falhou'}.`);
        res.json({
            success: true,
            dacEmailSent,
            pdfAttached: registro.dacPdfAttached,
            registro: { ...registro, arquivos: arquivos.map(({ blobUrl, pathname, ...arquivo }) => arquivo) }
        });
    } catch (error) {
        await Promise.all(removerArquivos.map(url => deleteBlob(url, blobOptions()).catch(() => null)));
        console.error(`❌ [Atividades] Erro ao receber registro ${id}:`, error.message);
        res.status(400).json({ error: error.message || 'Não foi possível salvar o registro de atividades.' });
    }
});

async function buscarDatasCalendarioLegada(nomeEvento) {
    if (!nomeEvento) return [];
    try {
        if (!googleAuthClient) await initGoogleAuth();
        const agora = new Date();
        const tMin = new Date(agora.getFullYear() - 1, 0, 1).toISOString();
        const tMax = new Date(agora.getFullYear() + 3, 11, 31).toISOString();
        const buscar = async (calendarId, local) => {
            try {
                const r = await calendar.events.list({
                    auth: googleAuthClient, calendarId, timeMin: tMin, timeMax: tMax,
                    singleEvents: true, orderBy: 'startTime', maxResults: 2500
                });
                return (r.data.items || [])
                    .filter(e => e.start && (e.start.dateTime || e.start.date))
                    .map(e => ({ ...e, _calNome: local }));
            } catch { return []; }
        };
        const eventos = [
            ...(await buscar(CALENDAR_IDS.teatro, 'Teatro Carmen Fossari')),
            ...(await buscar(CALENDAR_IDS.igrejinha, 'Igrejinha da UFSC'))
        ];
        const normalizar = s => (s || '').toLowerCase()
            .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
            .replace(/[^a-z0-9\s]/g, '').replace(/\s+/g, ' ').trim();
        const palavras = normalizar(nomeEvento).split(' ').filter(w => w.length >= 3);
        const palavrasLongas = palavras.filter(w => w.length >= 7);
        const alvo = new Set(palavras);
        const matches = eventos.filter(e => {
            const titulo = new Set(normalizar(e.summary).split(' ').filter(w => w.length >= 3));
            if (!titulo.size || !alvo.size) return false;
            const inter = [...alvo].filter(w => titulo.has(w)).length;
            const sim = inter / new Set([...alvo, ...titulo]).size;
            return sim >= 0.30 && (!palavrasLongas.length || palavrasLongas.some(w => titulo.has(w)));
        });
        return matches.map(e => {
            const ini = e.start.dateTime || e.start.date;
            const fim = e.end?.dateTime || e.end?.date || '';
            const data = ini.split('T')[0];
            const inicio = ini.includes('T') ? ini.split('T')[1].substring(0, 5) : '';
            const final = fim.includes('T') ? fim.split('T')[1].substring(0, 5) : '';
            return {
                data,
                horario: inicio && final ? `${inicio} às ${final}` : (inicio || ''),
                resumo: e.summary || '',
                local: e._calNome
            };
        });
    } catch (e) {
        console.warn('⚠️ [Calendar] Falha ao buscar datas para termo legado:', e.message);
        return [];
    }
}

async function buscarDadosInscricaoForms(id) {
    if (!String(id).startsWith('forms_')) return null;
    try {
        if (!googleAuthClient) await initGoogleAuth();
        await getConfigs('GET /api/agendamento/forms');

        let response;
        try {
            response = await sheets.spreadsheets.values.get({
                auth: googleAuthClient, spreadsheetId: SPREADSHEET_ID,
                range: 'Respostas ao formulário 1!A:ZZ'
            });
        } catch {
            const meta = await sheets.spreadsheets.get({ auth: googleAuthClient, spreadsheetId: SPREADSHEET_ID });
            const firstSheetName = meta.data?.sheets?.[0]?.properties?.title;
            if (!firstSheetName) return null;
            response = await sheets.spreadsheets.values.get({
                auth: googleAuthClient, spreadsheetId: SPREADSHEET_ID,
                range: `'${firstSheetName}'!A:ZZ`
            });
        }

        const rows = response.data.values || [];
        const headers = rows[0] || [];
        const lowerHeaders = headers.map(h => String(h || '').toLowerCase());
        const findIndex = keywords => lowerHeaders.findIndex(h => keywords.some(k => h.includes(k)));
        const emailIndex = findIndex(['endereço de e-mail', 'e-mail', 'email', 'e mail']);
        const phoneIndex = findIndex(['telefone', 'celular', 'contato', 'phone', 'whatsapp', 'mobile']);
        const eventIndex = findIndex(['nome do evento', 'título do projeto', 'event name', 'project title']);
        const nameIndex = lowerHeaders.findIndex(h =>
            (h.includes('nome completo') && !h.includes('representante')) || h.includes('full name')
        );

        const idNormalizado = String(id);
        const row = rows.slice(1).find((values, rowIndex) => {
            const email = emailIndex >= 0 ? String(values[emailIndex] || '').trim().toLowerCase() : '';
            const evento = eventIndex >= 0 ? String(values[eventIndex] || '').trim() : 'Evento (Forms)';
            const candidate = `forms_${email || 'noemail'}_${evento.toLowerCase().replace(/\s+/g, '_')}`;
            const deterministicCandidate = `${candidate}_${rowIndex}`;
            return candidate === idNormalizado || deterministicCandidate === idNormalizado;
        });
        if (!row) return null;

        const email = emailIndex >= 0 ? String(row[emailIndex] || '').trim() : '';
        const evento = eventIndex >= 0 ? String(row[eventIndex] || '').trim() : 'Evento (Forms)';
        const nome = nameIndex >= 0 ? String(row[nameIndex] || '').trim() : 'Inscrição Forms';
        const telefone = phoneIndex >= 0 ? String(row[phoneIndex] || '').trim() : '';
        const etapasMap = await getLegadasEtapas();
        const etapas = etapasMap[id] || {};
        const calendarDates = Object.keys(etapas).length ? [] : await buscarDatasCalendarioLegada(evento);
        const termoMap = await getTermosLegadas();
        const termo = termoMap[id] || {};
        const localNome = termo.espacoIgreja ? 'Igrejinha da UFSC'
            : termo.espacoTeatro ? 'Teatro Carmen Fossari'
            : calendarDates[0]?.local || 'Teatro Carmen Fossari';

        return {
            id, nome, email, telefone, evento, localNome,
            local: localNome.toLowerCase().includes('igrej') ? 'igrejinha' : 'teatro',
            etapas, calendarDates,
            termoAssinado: termo.termoAssinado === true,
            termoDados: termo.termoDados || null,
            termoPdf: termo.termoPdf || null
        };
    } catch (e) {
        console.error('[/api/agendamento/:id] erro ao buscar inscrição Forms:', e.message);
        return null;
    }
}

async function buscarInscricaoFormsPorEmail(emailBuscado) {
    const emailAlvo = String(emailBuscado || '').trim().toLowerCase();
    if (!emailAlvo) return null;
    try {
        if (!googleAuthClient) await initGoogleAuth();
        await getConfigs('buscar termo Forms por e-mail');
        let response;
        try {
            response = await sheets.spreadsheets.values.get({
                auth: googleAuthClient, spreadsheetId: SPREADSHEET_ID,
                range: 'Respostas ao formulário 1!A:ZZ'
            });
        } catch {
            const meta = await sheets.spreadsheets.get({ auth: googleAuthClient, spreadsheetId: SPREADSHEET_ID });
            const firstSheetName = meta.data?.sheets?.[0]?.properties?.title;
            if (!firstSheetName) return null;
            response = await sheets.spreadsheets.values.get({
                auth: googleAuthClient, spreadsheetId: SPREADSHEET_ID,
                range: `'${firstSheetName}'!A:ZZ`
            });
        }
        const rows = response.data.values || [];
        const headers = (rows[0] || []).map(h => String(h || '').toLowerCase());
        const findIndex = keywords => headers.findIndex(h => keywords.some(k => h.includes(k)));
        const emailIndex = findIndex(['endereço de e-mail', 'e-mail', 'email', 'e mail']);
        const eventIndex = findIndex(['nome do evento', 'título do projeto', 'event name', 'project title']);
        if (emailIndex < 0 || eventIndex < 0) return null;
        const row = rows.slice(1).find(values =>
            String(values[emailIndex] || '').trim().toLowerCase() === emailAlvo
        );
        if (!row) return null;
        const evento = String(row[eventIndex] || '').trim() || 'Evento (Forms)';
        const id = `forms_${emailAlvo}_${evento.toLowerCase().replace(/\s+/g, '_')}`;
        return buscarDadosInscricaoForms(id);
    } catch (e) {
        console.error('❌ [Sheets] Erro ao buscar termo Forms por e-mail:', e.message);
        return null;
    }
}

const REGISTROS_ATIVIDADES_KEY = 'registros_atividades_v1';

async function getRegistrosAtividades() {
    try {
        if (!redis) return {};
        return parseRedisValue(await redis.get(REGISTROS_ATIVIDADES_KEY)) || {};
    } catch (error) {
        console.error('❌ [Atividades] Erro ao buscar registros salvos:', error.message);
        return {};
    }
}

async function saveRegistroAtividadesLegado(id, dados) {
    try {
        if (!redis) return false;
        const registros = await getRegistrosAtividades();
        registros[String(id)] = dados;
        await redis.set(REGISTROS_ATIVIDADES_KEY, registros);
        return true;
    } catch (error) {
        console.error('❌ [Atividades] Erro ao salvar registro legado:', error.message);
        return false;
    }
}

async function buscarInscricaoPorId(id) {
    const idNormalizado = String(id || '');
    if (!idNormalizado) return null;
    const agendamentos = await getAgendamentos();
    const agendamento = agendamentos.find(item => String(item.id) === idNormalizado);
    if (agendamento) return { ...agendamento, isLegada: false };
    const legado = await buscarDadosInscricaoForms(idNormalizado);
    return legado ? { ...legado, isLegada: true } : null;
}

async function buscarInscricaoParaRegistroAtividades(id) {
    return buscarInscricaoPorId(id);
}

async function obterRegistroAtividadesSalvo(id, inscricao) {
    if (inscricao?.registroAtividades && typeof inscricao.registroAtividades === 'object') {
        return inscricao.registroAtividades;
    }
    const registros = await getRegistrosAtividades();
    return registros[String(id)] || null;
}

async function salvarRegistroAtividades(id, inscricao, dados) {
    if (inscricao?.isLegada) return saveRegistroAtividadesLegado(id, dados);
    return updateAgendamento(id, { registroAtividades: dados });
}

function obterEventosRegistroAtividades(inscricao) {
    const eventos = [];
    const nomesEtapas = { evento: 'Evento' };

    if (inscricao?.etapas && typeof inscricao.etapas === 'object' && inscricao.etapas.evento) {
        const chave = 'evento';
        const valor = inscricao.etapas.evento;
        {
            const itens = Array.isArray(valor) ? valor : [valor];
            itens.forEach((item, index) => {
                if (!item || (!item.data && !item.horario)) return;
                eventos.push({
                    id: `etapa-${chave}-${index + 1}`,
                    label: itens.length > 1
                        ? `${nomesEtapas[chave] || chave} ${index + 1}`
                        : (nomesEtapas[chave] || chave),
                    data: String(item.data || ''),
                    horario: String(item.horario || '')
                });
            });
        }
    }

    if (!eventos.length && Array.isArray(inscricao?.calendarDates)) {
        inscricao.calendarDates.forEach((item, index) => {
            if (!item) return;
            eventos.push({
                id: `calendario-${index + 1}`,
                label: 'Evento',
                data: String(item.data || ''),
                horario: String(item.horario || '')
            });
        });
    }

    if (!eventos.length) {
        const dataHorario = inscricao?.dataHorarioEvento
            || inscricao?.termoDados?.dataHorarioEvento
            || '';
        eventos.push({
            id: 'evento-1',
            label: 'Evento',
            data: '',
            horario: String(dataHorario)
        });
    }

    return eventos;
}

// Buscar uma única inscrição pelo ID (usado pela página do termo digital)
app.get('/api/agendamento/:id', async (req, res) => {
    const { id } = req.params;
    if (!id) return res.status(400).json({ error: 'ID não fornecido' });
    try {
        const agendamentos = await getAgendamentos();
        const ag = agendamentos.find(a => String(a.id) === String(id)) || await buscarDadosInscricaoForms(id);
        if (!ag) return res.status(404).json({ error: 'Inscrição não encontrada' });

        // Montar string descritiva de data/horário a partir das etapas (se existirem)
        const nomesEtapas = { ensaio: 'Ensaio', montagem: 'Montagem', evento: 'Evento', desmontagem: 'Desmontagem' };
        const partes = [];
        if (ag.etapas) {
            for (const key of Object.keys(ag.etapas)) {
                const itens = Array.isArray(ag.etapas[key]) ? ag.etapas[key] : [ag.etapas[key]];
                itens.forEach((it, i) => {
                    if (it && it.data && it.horario) {
                        const label = itens.length > 1 ? `${nomesEtapas[key]} ${i + 1}` : nomesEtapas[key];
                        const dataBr = it.data.split('-').reverse().join('/');
                        partes.push(`${label}: ${dataBr}, ${it.horario}`);
                    }
                });
            }
        }
        if (!partes.length && Array.isArray(ag.calendarDates)) {
            ag.calendarDates.forEach(cd => {
                if (cd?.data) {
                    const dataBr = cd.data.split('-').reverse().join('/');
                    partes.push(`${dataBr}${cd.horario ? ', ' + cd.horario : ''}`);
                }
            });
        }
        const dataHorarioEvento = partes.join(' | ');

        res.json({
            id: ag.id,
            nome: ag.nome || '',
            email: ag.email || '',
            telefone: ag.telefone || '',
            evento: ag.evento || '',
            localNome: ag.localNome || '',
            local: ag.local || '',
            calendarId: ag.calendarId || '',
            dataHorarioEvento,
            etapas: ag.etapas || {},
            termoAssinado: ag.termoAssinado === true,
            termoDados: ag.termoDados || null
        });
    } catch (e) {
        console.error('[/api/agendamento/:id] erro:', e);
        res.status(500).json({ error: 'Erro ao buscar inscrição' });
    }
});

app.get('/api/admin/arquivadas', requireAdminSessionOuToken, async (_req, res) => {
    try {
        if (!redis) return res.status(503).json({ error: 'Armazenamento de inscrições indisponível.' });
        const [arquivadas, ultimaExecucao] = await Promise.all([
            getArchiveRecords(),
            redis.get('inscricoes_arquivamento_ultima_execucao')
        ]);
        const registros = arquivadas
            .filter(item => item?.archiveStatus === 'archived')
            .sort((a, b) => String(b.lastEventEnd || '').localeCompare(String(a.lastEventEnd || '')))
            .map(registroArquivadoPublico);
        res.json({ records: registros, lastRun: parseRedisValue(ultimaExecucao) || null });
    } catch (error) {
        console.error('❌ [Arquivo] Falha ao listar inscrições arquivadas:', error.message);
        res.status(500).json({ error: 'Não foi possível carregar o arquivo.' });
    }
});

// Acesso rápido (Muse): geração, consulta e revogação do token de leitura.
// O token é guardado no Redis só como hash e exibido uma única vez, na
// resposta do POST. Gerar um novo invalida o anterior.
app.get('/api/admin/acesso-rapido/token', requireAdminSession, async (_req, res) => {
    if (!redis) return res.status(503).json({ error: 'Armazenamento indisponível.' });
    const hash = await redis.get(ACESSO_RAPIDO_TOKEN_KEY);
    res.json({ configurado: typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash) });
});

app.post('/api/admin/acesso-rapido/token', requireAdminSession, async (_req, res) => {
    if (!redis) return res.status(503).json({ error: 'Armazenamento indisponível.' });
    const token = gerarTokenAcessoRapido();
    await redis.set(ACESSO_RAPIDO_TOKEN_KEY, hashTokenAcessoRapido(token));
    res.json({ success: true, token });
});

app.delete('/api/admin/acesso-rapido/token', requireAdminSession, async (_req, res) => {
    if (!redis) return res.status(503).json({ error: 'Armazenamento indisponível.' });
    await redis.del(ACESSO_RAPIDO_TOKEN_KEY);
    res.json({ success: true });
});

app.post('/api/admin/arquivamento/sincronizar', requireAdminSession, async (_req, res) => {
    if (!redis) return res.status(503).json({ error: 'Armazenamento de inscrições indisponível.' });
    try {
        const resultado = await executarArquivamento();
        const ultimaExecucao = {
            at: new Date().toISOString(),
            trigger: 'painel',
            processed: resultado.processed,
            archived: resultado.archived,
            failed: resultado.failed,
            attachmentsCleanup: resultado.attachmentsCleanup,
            nextCheckAt: resultado.nextCheckAt
        };
        await redis.set('inscricoes_arquivamento_ultima_execucao', ultimaExecucao);
        const registros = (await getArchiveRecords())
            .filter(item => item?.archiveStatus === 'archived')
            .sort((a, b) => String(b.lastEventEnd || '').localeCompare(String(a.lastEventEnd || '')))
            .map(registroArquivadoPublico);
        res.json({
            records: registros,
            archived: resultado.archived,
            attachmentsCleanup: resultado.attachmentsCleanup,
            nextCheckAt: resultado.nextCheckAt,
            blocked: resultado.blocked,
            blockedCount: resultado.blockedCount
        });
    } catch (error) {
        console.error('❌ [Arquivo] Falha ao sincronizar automaticamente:', error.message);
        res.status(error.statusCode || 503).json({ error: error.message || 'Não foi possível atualizar o arquivo.' });
    }
});

app.post('/api/admin/arquivar-manual', requireAdminSession, async (req, res) => {
    if (!redis) return res.status(503).json({ error: 'Armazenamento de inscrições indisponível.' });
    const ids = Array.isArray(req.body?.ids)
        ? [...new Set(req.body.ids.map(item => String(item || '').trim()).filter(Boolean))].slice(0, 500)
        : [];
    if (!ids.length) return res.status(400).json({ error: 'Informe ao menos uma inscrição para arquivar.' });

    const lockToken = randomUUID();
    const locked = await redis.set(ARQUIVAMENTO_LOCK_KEY, lockToken, { nx: true, ex: 180 });
    if (!locked) {
        return res.status(409).json({ error: 'Outro processo de arquivamento já está em andamento.' });
    }
    try {
        const inscricoesRedis = await getAgendamentos();
        let formsResult = { inscricoes: [], aviso: '' };
        let avisoLegadas = '';
        try {
            if (!googleAuthClient) await initGoogleAuth();
            if (!googleAuthClient) {
                avisoLegadas = 'Autenticação do Google indisponível — inscrições do Forms não foram localizadas.';
            } else {
                const calendarIds = [...new Set([
                    ...Object.values(CALENDAR_IDS),
                    ...inscricoesRedis.map(obterCalendarIdInscricao)
                ].filter(Boolean))];
                const eventosPorCalendario = new Map();
                await Promise.all(calendarIds.map(async calendarId => {
                    eventosPorCalendario.set(calendarId, await listarEventosCalendarioParaArquivo(calendarId, new Date()));
                }));
                formsResult = await carregarInscricoesFormsLegadasParaArquivo(inscricoesRedis, eventosPorCalendario);
                avisoLegadas = formsResult.aviso || '';
            }
        } catch (e) {
            avisoLegadas = `Não foi possível consultar inscrições do Forms: ${e.message}`;
        }

        const todas = [...inscricoesRedis, ...formsResult.inscricoes];
        const porId = new Map();
        for (const inscricao of todas) {
            if (inscricao?.id) porId.set(String(inscricao.id), inscricao);
            if (inscricao?.legacyId) porId.set(String(inscricao.legacyId), inscricao);
        }

        const arquivadas = await getArchiveRecords();
        const jaArquivadas = new Set(arquivadas
            .filter(item => item?.archiveStatus === 'archived')
            .flatMap(item => [item.id, item.legacyId].filter(Boolean).map(String)));
        const resultados = [];
        const naoEncontradas = [];
        let novosArquivados = 0;
        for (const id of ids) {
            const inscricao = porId.get(id);
            if (!inscricao) {
                naoEncontradas.push(id);
                continue;
            }
            const chave = String(inscricao.id || id);
            if (jaArquivadas.has(chave) || (inscricao.legacyId && jaArquivadas.has(String(inscricao.legacyId)))) {
                resultados.push({ id: chave, archived: true, alreadyArchived: true });
                continue;
            }
            // Arquivamento manual: sem prova de datas do calendário.
            // O registro fica sem lastEventEnd/calendarEvents e a aba Arquivo
            // o exibe sem data, ordenado após os registros com data.
            const registro = {
                ...criarRegistroArquivado(inscricao, { ultimoEventoEm: null, eventos: [] }),
                archiveStatus: 'archived',
                uploadedFileCount: 0,
                uploadedFileBytes: 0,
                attachmentsCleanupStatus: 'complete',
                attachmentsCleanupUnmanagedCount: 0,
                arquivadoManual: true
            };
            arquivadas.push(registro);
            jaArquivadas.add(chave);
            if (inscricao.legacyId) jaArquivadas.add(String(inscricao.legacyId));
            novosArquivados++;
            resultados.push({ id: chave, archived: true, manual: true });
            console.info(`[Arquivo] Inscrição ${chave} arquivada manualmente.`);
        }
        if (novosArquivados > 0) await atualizarInscricoesArquivadas(arquivadas);
        res.json({
            success: naoEncontradas.length === 0,
            archived: resultados.filter(item => item.archived).length,
            results: resultados,
            notFound: naoEncontradas,
            warnings: avisoLegadas ? [avisoLegadas] : []
        });
    } catch (error) {
        console.error('❌ [Arquivo] Falha ao arquivar manualmente:', error.message);
        res.status(500).json({ error: 'Não foi possível arquivar as inscrições.' });
    } finally {
        const lockAtual = await redis.get(ARQUIVAMENTO_LOCK_KEY).catch(() => null);
        if (String(lockAtual || '') === lockToken) {
            await redis.del(ARQUIVAMENTO_LOCK_KEY).catch(() => null);
        }
    }
});

app.get('/api/admin/arquivadas/:id/termo.pdf', requireAdminSession, async (req, res) => {
    try {
        if (!blobStorageReady) return res.status(503).send('Armazenamento privado indisponível.');
        const id = String(req.params.id || '');
        const registro = (await getArchiveRecords()).find(item =>
            String(item.id) === id && item.archiveStatus === 'archived'
        );
        const blobUrl = registro?.termoPdf?.blobUrl;
        if (!blobUrl || !String(registro.termoPdf.pathname || '').startsWith('termos/assinados/')) {
            return res.status(404).send('PDF do termo não disponível no arquivo.');
        }
        const arquivo = await getBlob(blobUrl, blobOptions({ access: 'private', useCache: false }));
        if (arquivo.statusCode !== 200 || !arquivo.stream) {
            return res.status(404).send('PDF do termo indisponível.');
        }
        const nome = String(registro.termoPdf.fileName || 'termo-assinado.pdf')
            .replace(/[^a-zA-Z0-9_.-]/g, '_');
        res.set({
            'Content-Type': 'application/pdf',
            'Content-Disposition': `attachment; filename="${encodeURIComponent(nome)}"`,
            'Cache-Control': 'private, no-store'
        });
        Readable.fromWeb(arquivo.stream).pipe(res);
    } catch (error) {
        console.error('❌ [Arquivo] Falha ao abrir PDF do termo:', error.message);
        res.status(500).send('Não foi possível abrir o PDF do termo.');
    }
});

app.post('/api/admin/oficializar-inscricoes', requireAdminSession, async (req, res) => {
    const idsRecebidos = Array.isArray(req.body?.ids) ? req.body.ids : [];
    const ids = [...new Set(idsRecebidos.map(id => String(id || '').trim()).filter(Boolean))];
    const oficializar = req.body?.horariosOficializados;

    if (ids.length === 0 || ids.length > 100 || typeof oficializar !== 'boolean') {
        return res.status(400).json({ success: false, error: 'Selecione inscrições válidas para atualizar.' });
    }
    if (!redis) {
        return res.status(503).json({ success: false, error: 'O armazenamento de inscrições está indisponível.' });
    }

    try {
        const agendamentos = await getAgendamentos();
        const agendamentosPorId = new Map(agendamentos.map(item => [String(item.id), item]));
        const selecionados = ids.map(id => agendamentosPorId.get(id));
        if (selecionados.some(item => !item)) {
            return res.status(404).json({
                success: false,
                error: 'Uma ou mais inscrições não estão disponíveis para oficialização. Atualize o painel; eventos manuais do calendário já permanecem bloqueados.'
            });
        }
        if (selecionados.some(item =>
            ehRascunhoUnificado(item)
            || item.calendarSynced !== true
            || !cronogramaValido(item.etapas)
        )) {
            return res.status(409).json({
                success: false,
                error: 'Uma ou mais inscrições ainda não têm um cronograma completo sincronizado com o calendário.'
            });
        }

        if (oficializar && !selecionados.every(item => item.horariosOficializados === true)) {
            const idsSelecionados = new Set(ids);
            for (let index = 0; index < selecionados.length; index++) {
                const candidata = selecionados[index];
                const conflitoNaSelecao = selecionados.slice(0, index).some(outra =>
                    schedulesConflict(candidata.etapas, outra.etapas, undefined, {
                        compareDifferentLocations: UNIFICAR_ESPACOS,
                        firstLocation: candidata.local,
                        secondLocation: outra.local
                    })
                );
                const conflitoOficializado = agendamentos.some(outra =>
                    !idsSelecionados.has(String(outra.id))
                    && outra.horariosOficializados === true
                    && !ehRascunhoUnificado(outra)
                    && schedulesConflict(candidata.etapas, outra.etapas, undefined, {
                        compareDifferentLocations: UNIFICAR_ESPACOS,
                        firstLocation: candidata.local,
                        secondLocation: outra.local
                    })
                );
                if (conflitoNaSelecao || conflitoOficializado) {
                    return res.status(409).json({
                        success: false,
                        error: 'Os horários selecionados coincidem entre si ou com outro evento já oficializado. Selecione uma combinação sem conflito.'
                    });
                }
            }
        }

        const idsSelecionados = new Set(ids);
        const atualizados = agendamentos.map(item => idsSelecionados.has(String(item.id))
            ? { ...item, horariosOficializados: oficializar }
            : item
        );
        await redis.set(AGENDAMENTOS_KEY, atualizados);

        return res.json({
            success: true,
            horariosOficializados: oficializar,
            updated: ids.length
        });
    } catch (error) {
        console.error('❌ [Oficialização] Falha ao atualizar horários:', error.message);
        return res.status(500).json({ success: false, error: 'Não foi possível atualizar a oficialização dos horários.' });
    }
});

app.get('/api/admin/dados-unificados', (req, res, next) => {
    if (req.query.incluirArquivadas === 'true') return requireAdminSessionOuToken(req, res, next);
    next();
}, async (req, res) => {
    const incluirArquivadas = req.query.incluirArquivadas === 'true';
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.set('Pragma', 'no-cache');
    if (!googleAuthClient) await initGoogleAuth();
    try {
                await getConfigs('GET /api/admin/dados-unificados'); // Garantir que temos o ID mais recente
        let rows = [];
        let sheetsOk = false;
        try {
            let response;
            try {
                // Tentar primeiro a aba padrão
                response = await sheets.spreadsheets.values.get({
                    auth: googleAuthClient,
                    spreadsheetId: SPREADSHEET_ID,
                    range: 'Respostas ao formulário 1!A:ZZ'
                });
            } catch (sheetError) {
                console.warn('⚠️ [Sheets] Aba "Respostas ao formulário 1" não encontrada, tentando fallback...');
                const meta = await sheets.spreadsheets.get({ auth: googleAuthClient, spreadsheetId: SPREADSHEET_ID });
                if (meta.data && meta.data.sheets && meta.data.sheets.length > 0) {
                    const firstSheetName = meta.data.sheets[0].properties.title;
                    console.log(`[Sheets] Tentando aba: ${firstSheetName}`);
                    response = await sheets.spreadsheets.values.get({
                        auth: googleAuthClient,
                        spreadsheetId: SPREADSHEET_ID,
                        range: `'${firstSheetName}'!A:ZZ`
                    });
                } else {
                    throw new Error('Nenhuma aba encontrada na planilha.');
                }
            }
            rows = response.data.values || [];
            sheetsOk = true;
        } catch (sheetsError) {
            console.warn('⚠️ [Sheets] Não foi possível acessar a planilha — exibindo apenas dados do Redis:', sheetsError.message);
            rows = [];
        }
        const headers = rows[0] || []; console.log("DEBUG: Headers encontrados:", headers.length, headers.slice(0, 5));
        const dataSegundaEtapa = rows.slice(1); console.log("DEBUG: Linhas de dados encontradas:", dataSegundaEtapa.length);
        // Log temporário para diagnóstico: mostra e-mails das últimas 5 linhas do Sheets
        const indicesEmailDiag = headers.reduce((acc, h, i) => { if (['endereço de e-mail','e-mail','email'].some(k => h.toLowerCase().includes(k))) acc.push(i); return acc; }, []);
        const ultimas5 = dataSegundaEtapa.slice(-5);
        console.log("DEBUG: E-mails das últimas 5 linhas do Sheets:", ultimas5.map(s => indicesEmailDiag.map(i => s[i]).filter(Boolean).join(' | ')));

        // Identificar colunas de e-mail e telefone
        const findIndices = (keywords) => headers.reduce((acc, h, i) => {
            if (keywords.some(k => h.toLowerCase().includes(k))) acc.push(i);
            return acc;
        }, []);

        const indicesEmail = findIndices(['endereço de e-mail', 'e-mail', 'email', 'e mail']);
        const indicesTelefone = findIndices(['telefone', 'celular', 'contato', 'phone', 'whatsapp', 'mobile']);
        const idxNomeEventoSheet = headers.findIndex(h =>
            h.toLowerCase().includes('nome do evento') ||
            h.toLowerCase().includes('título do projeto') ||
            h.toLowerCase().includes('event name') ||
            h.toLowerCase().includes('project title')
        );
        const idxNomeProponenteSheet = headers.findIndex(h =>
            (h.toLowerCase().includes('nome completo') && !h.toLowerCase().includes('representante')) ||
            h.toLowerCase().includes('full name')
        );

        const mapeamentoLocais = {
            'oto.bezerra@ufsc.br': 'Teatro',
            [CALENDAR_IDS.igrejinha]: 'Igrejinha',
            'teatro': 'Teatro',
            'igrejinha': 'Igrejinha'
        };
        const agendamentosPrimeiraEtapa = await getAgendamentos();
        const unificados = [];

        // Processar agendamentos da primeira etapa do mais recente para o mais antigo
        // Assim a inscrição mais nova tem prioridade na busca pela linha do Sheets correspondente,
        // evitando que inscrições antigas consumam linhas destinadas às novas.
        // usedSheetIndices garante que cada linha do Sheets case com no máximo UMA inscrição Redis.
        const usedSheetIndices = new Set();
        const agendamentosOrdenados = [...agendamentosPrimeiraEtapa].reverse();

        for (const p of agendamentosOrdenados) {
            // O modo unificado grava a primeira etapa como rascunho para que
            // o proponente possa concluir o formulário complementar. Esse
            // rascunho não pode ser associado a uma linha do Forms, exibido
            // no painel ou sincronizado com o Calendar antes da conclusão.
            if (ehRascunhoUnificado(p)) {
                console.log(`⏳ [Rascunho unificado] Ignorado até a conclusão: ${p.evento || 'sem nome'} | ID: ${p.id}`);
                continue;
            }

            const localNomeResolvido = p.localNome || mapeamentoLocais[p.local] || mapeamentoLocais[p.calendarId] || 'Teatro';
            const calIdInscricao = p.calendarId || CALENDAR_IDS[(p.local || 'teatro').toLowerCase()] || CALENDAR_IDS.teatro;

            // O modo unificado tem todos os dados da segunda etapa no próprio
            // registro do Redis. Ele nunca deve ser relacionado a uma linha do
            // Google Forms, mesmo que o proponente também tenha respostas
            // antigas na planilha.
            if (p.inscricaoTeste === true) {
                unificados.push({
                    primeiraEtapa: { ...p, localNome: localNomeResolvido },
                    segundaEtapa: null,
                    status: 'Completo (Unificado)',
                    eventosExistem: true
                });
                continue;
            }

            const pEmail = (p.email || '').trim().toLowerCase();
            const pTelefone = (p.telefone || '').replace(/\D/g, '');

            // Buscar a resposta mais recente (última na planilha) que coincida com e-mail ou telefone
            // e que ainda não tenha sido usada por outra inscrição Redis
            let correspondenciaIdx = -1;
            for (let i = dataSegundaEtapa.length - 1; i >= 0; i--) {
                if (usedSheetIndices.has(i)) continue;
                const s = dataSegundaEtapa[i];
                const sEmail = indicesEmail.map(idx => (s[idx] || '').trim().toLowerCase());
                const sTelefone = indicesTelefone.map(idx => (s[idx] || '').replace(/\D/g, ''));
                const matchesEmail = pEmail && sEmail.includes(pEmail);
                const matchesTelefone = pTelefone && pTelefone.length >= 8 && sTelefone.some(st => st && st.includes(pTelefone));
                if (matchesEmail || matchesTelefone) { correspondenciaIdx = i; break; }
            }
            const correspondencia = correspondenciaIdx >= 0 ? dataSegundaEtapa[correspondenciaIdx] : null;

            // Inscrições concluídas pelo modo unificado já possuem todas as etapas
            // salva no Redis e devem aparecer no painel sem depender do Google Forms.
            if (!correspondencia && p.inscricaoTesteConcluida === true) {
                unificados.push({
                    primeiraEtapa: { ...p, localNome: localNomeResolvido },
                    segundaEtapa: {
                        headers: ['Segunda etapa', 'Status'],
                        valores: ['Modo unificado', 'Concluída']
                    },
                    status: 'Completo (Unificado)',
                    eventosExistem: true
                });
                continue;
            }

            if (correspondencia) {
                usedSheetIndices.add(correspondenciaIdx);
                if (p.inscricaoTeste !== true && !incluirArquivadas) {
                    await sincronizarDocumentosForms(p, headers, correspondencia);
                }
                // Etapa 2 encontrada — criar eventos no Calendar se ainda não foram criados
                if (!incluirArquivadas && p.calendarSynced !== true) {
                    try {
                        const nomesEtapas = { ensaio: 'Ensaio', montagem: 'Montagem', evento: 'Evento', desmontagem: 'Desmontagem' };
                        const linhasEtapas = [];
                        for (const key of Object.keys(p.etapas || {})) {
                            const itens = Array.isArray(p.etapas[key]) ? p.etapas[key] : [p.etapas[key]];
                            for (let i = 0; i < itens.length; i++) {
                                const item = itens[i];
                                const label = itens.length > 1 ? `${nomesEtapas[key]} ${i + 1}` : nomesEtapas[key];
                                const eventoCriado = await createCalendarEvent(
                                    `${label}: ${p.evento}`,
                                    `Em análise\nLocal: ${localNomeResolvido}`,
                                    item.data, item.horario, calIdInscricao, p.id
                                );
                                if (!eventoCriado) {
                                    throw new Error(`Não foi possível criar o evento da etapa ${label}.`);
                                }
                                const [ano, mes, dia] = (item.data || '').split('-');
                                const dataFormatada = ano ? `${dia}/${mes}/${ano}` : item.data;
                                linhasEtapas.push(`<tr><td style="border:1px solid #ddd;padding:8px"><strong>${label}</strong></td><td style="border:1px solid #ddd;padding:8px">${dataFormatada}</td><td style="border:1px solid #ddd;padding:8px">${item.horario || ''}</td></tr>`);
                            }
                        }
                        await updateAgendamento(p.id, { calendarSynced: true });
                        console.log(`✅ [Calendar] Eventos criados para inscrição completa: ${p.evento} (${p.email})`);

                        // Notificar administradores sobre inscrição completa
                        const tabelaEtapas = linhasEtapas.length > 0
                            ? `<table style="width:100%;border-collapse:collapse;margin-top:10px"><tr style="background:#f8f9fa"><th style="border:1px solid #ddd;padding:8px;text-align:left">Etapa</th><th style="border:1px solid #ddd;padding:8px;text-align:left">Data</th><th style="border:1px solid #ddd;padding:8px;text-align:left">Horário</th></tr>${linhasEtapas.join('')}</table>`
                            : '<p style="color:#888">Cronograma não informado na etapa 1.</p>';
                        const htmlAdmin = `
                        <div style="font-family:sans-serif;max-width:650px;margin:auto;border:1px solid #ddd;border-radius:12px;overflow:hidden;color:#333">
                            <div style="background:linear-gradient(135deg,#667eea,#764ba2);padding:24px 30px;text-align:center">
                                <h2 style="margin:0;color:#fff;font-size:19px">Confirmação de inscrição enviada</h2>
                                <p style="margin:6px 0 0;color:rgba(255,255,255,.8);font-size:13px">Notificação administrativa — DAC/UFSC</p>
                            </div>
                            <div style="padding:28px 30px">
                                <p style="font-size:15px;margin-top:0">A inscrição foi concluída com as duas etapas preenchidas, e o e-mail de confirmação foi enviado ao proponente.</p>
                                <div style="background:#f8f9fb;border:1px solid #e5e7eb;border-radius:8px;padding:16px 18px;margin:0 0 20px">
                                    <p style="margin:0 0 6px;font-size:13px;color:#555"><strong>Proponente:</strong> ${escapeHtml(p.nome || 'N/A')}</p>
                                    <p style="margin:0 0 6px;font-size:13px;color:#555"><strong>E-mail:</strong> ${escapeHtml(p.email || 'N/A')}</p>
                                    <p style="margin:0 0 6px;font-size:13px;color:#555"><strong>Telefone:</strong> ${escapeHtml(p.telefone || 'N/A')}</p>
                                    <p style="margin:0 0 6px;font-size:13px;color:#555"><strong>Nome do evento:</strong> ${escapeHtml(p.evento || 'N/A')}</p>
                                    <p style="margin:0;font-size:13px;color:#555"><strong>Local:</strong> ${escapeHtml(localNomeResolvido)}</p>
                                </div>
                                <p style="font-size:13px;color:#555;line-height:1.6;margin:0">O comprovante completo permanece no e-mail encaminhado ao proponente. A inscrição também foi registrada no sistema e os eventos foram sincronizados com o calendário.</p>
                                <hr style="border:0;border-top:1px solid #eee;margin:24px 0">
                                <p style="font-size:11px;color:#aaa;text-align:center">
                                    UFSC — Secretaria de Cultura, Arte e Esporte · Departamento Artístico Cultural (DAC)<br>
                                    Rua Desembargador Vitor Lima, 117 — Trindade — CEP 88040-400 — Florianópolis/SC
                                </p>
                            </div>
                        </div>`;
                        sendEmail(
                            'pautas.dac@contato.ufsc.br',
                            `📩 Confirmação enviada: ${p.evento || 'Novo Projeto'} — ${p.nome || ''} — DAC/UFSC`,
                            htmlAdmin
                        ).catch(err => console.error(`⚠️ [E-mail] Erro ao notificar admin sobre inscrição completa:`, err.message));

                        // O e-mail do proponente também é uma confirmação da
                        // inscrição completa. Nunca enviá-lo enquanto existir
                        // somente a primeira etapa no Redis.
                        if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(p.email || '').trim())) {
                            const htmlProponente = `
                            <div style="font-family:sans-serif;max-width:650px;margin:auto;border:1px solid #ddd;border-radius:12px;overflow:hidden;color:#333">
                                <div style="background:linear-gradient(135deg,#16a34a,#15803d);padding:24px 30px;text-align:center">
                                    <h2 style="margin:0;color:#fff;font-size:19px">Inscrição concluída com sucesso</h2>
                                    <p style="margin:6px 0 0;color:rgba(255,255,255,.85);font-size:13px">Comprovante — DAC/UFSC</p>
                                </div>
                                <div style="padding:28px 30px">
                                    <p style="font-size:15px;margin-top:0">Olá, <strong>${escapeHtml(p.nome || 'Proponente')}</strong>!</p>
                                    <p style="font-size:14px;line-height:1.6">As duas etapas da sua inscrição foram preenchidas. Sua inscrição foi registrada e encaminhada para análise da equipe do DAC.</p>
                                    <div style="background:#f8f9fb;border:1px solid #e5e7eb;border-radius:8px;padding:16px 18px;margin:0 0 20px">
                                        <p style="margin:0 0 6px;font-size:13px"><strong>Evento:</strong> ${escapeHtml(p.evento || 'N/A')}</p>
                                        <p style="margin:0;font-size:13px"><strong>Local:</strong> ${escapeHtml(localNomeResolvido)}</p>
                                    </div>
                                    <p style="font-size:14px;font-weight:600;margin-bottom:6px">Cronograma solicitado:</p>
                                    ${tabelaEtapas}
                                    <p style="font-size:13px;color:#555;margin-top:22px">Em caso de dúvidas, entre em contato com <a href="mailto:pautas.dac@contato.ufsc.br" style="color:#15803d;font-weight:bold">pautas.dac@contato.ufsc.br</a>.</p>
                                </div>
                            </div>`;
                            sendEmail(
                                p.email,
                                `✅ Inscrição concluída: ${p.evento || 'Novo Projeto'} — DAC/UFSC`,
                                htmlProponente
                            ).catch(err => console.error(`⚠️ [E-mail] Erro ao enviar confirmação ao proponente:`, err.message));
                        }
                    } catch (calErr) {
                        console.error(`⚠️ [Calendar] Falha ao criar eventos para ${p.email}:`, calErr.message);
                    }
                }
                unificados.push({
                    primeiraEtapa: { ...p, localNome: localNomeResolvido, calendarSynced: true },
                    segundaEtapa: { headers, valores: correspondencia },
                    status: 'Completo',
                    eventosExistem: true
                });
            } else {
                // Etapa 2 não encontrada — inscrição não existe para o painel (sem Calendar, sem listagem)
                console.log(`🚫 [Ignorada] Etapa 2 não encontrada para: ${p.evento || 'sem nome'} | email: ${p.email}`);
            }
        }

        // Adicionar o que sobrou da segunda etapa (Forms) - apenas os que não foram unificados ainda
        dataSegundaEtapa.forEach((s, idx) => {
            const emailSheet = (indicesEmail.length > 0 ? (s[indicesEmail[0]] || '').trim().toLowerCase() : '');
            const telefoneSheet = (indicesTelefone.length > 0 ? (s[indicesTelefone[0]] || '').replace(/\D/g, '') : '');

            // Usar o índice já rastreado para saber se essa linha já foi consumida por uma inscrição Redis
            if (!usedSheetIndices.has(idx)) {
                const nomeEventoSheet = (idxNomeEventoSheet >= 0 ? s[idxNomeEventoSheet] : 'Evento (Forms)') || 'Evento (Forms)';
                const nomeProponenteSheet = (idxNomeProponenteSheet >= 0 ? s[idxNomeProponenteSheet] : 'Inscrição Forms') || 'Inscrição Forms';

                const legacyId = `forms_${(emailSheet || 'noemail')}_${nomeEventoSheet.trim().toLowerCase()}`.replace(/\s+/g, '_');
                // A mesma pessoa pode enviar mais de uma resposta com o mesmo
                // e-mail e nome de evento. O índice da linha torna o ID
                // individual, sem depender do e-mail para identificar uma
                // inscrição.
                const deterministicId = `${legacyId}_${idx}`;

                unificados.push({
                    primeiraEtapa: {
                        id: deterministicId,
                        legacyId,
                        nome: nomeProponenteSheet,
                        email: emailSheet || 'N/A',
                        telefone: (indicesTelefone.length > 0 ? s[indicesTelefone[0]] : 'N/A') || 'N/A',
                        evento: nomeEventoSheet,
                        etapas: {},
                        isLegada: true
                    },
                    segundaEtapa: { headers, valores: s },
                    status: 'Completo (Forms)'
                });
            }
        });

        // Injetar etapas salvas manualmente para inscrições legadas
        const legadasEtapasMap = await getLegadasEtapas();
        const termosLegadasMap = await getTermosLegadas();
        const registrosAtividadesMap = await getRegistrosAtividades();
        unificados.forEach(u => {
            if (u.primeiraEtapa.isLegada && legadasEtapasMap[u.primeiraEtapa.id]) {
                u.primeiraEtapa.etapas = legadasEtapasMap[u.primeiraEtapa.id];
            }
            if (u.primeiraEtapa.isLegada && termosLegadasMap[u.primeiraEtapa.id]) {
                const termoSalvo = termosLegadasMap[u.primeiraEtapa.id];
                u.primeiraEtapa.termoAssinado = termoSalvo.termoAssinado === true;
                u.primeiraEtapa.termoDados = termoSalvo.termoDados || null;
            }
            if (u.primeiraEtapa.isLegada && registrosAtividadesMap[u.primeiraEtapa.id]) {
                u.primeiraEtapa.registroAtividades = registrosAtividadesMap[u.primeiraEtapa.id];
            }
        });

        // Enriquecer entradas legadas com eventos do Google Calendar (busca por nome do evento)
        const legadas = unificados.filter(u => u.primeiraEtapa.isLegada && Object.keys(u.primeiraEtapa.etapas||{}).length === 0);
        if (legadas.length > 0) {
            try {
                const agora = new Date();
                const tMin = new Date(agora.getFullYear() - 1, 0, 1).toISOString();
                const tMax = new Date(agora.getFullYear() + 3, 11, 31).toISOString();
                const fetchCal = async (calId) => {
                    try {
                        const r = await calendar.events.list({
                            auth: googleAuthClient, calendarId: calId,
                            timeMin: tMin, timeMax: tMax,
                            singleEvents: true, orderBy: 'startTime', maxResults: 2500
                        });
                        return (r.data.items || []).filter(e => e.start && (e.start.dateTime || e.start.date));
                    } catch (err) { return []; }
                };
                const [evTeat, evIgrej] = await Promise.all([
                    fetchCal(CALENDAR_IDS.teatro),
                    fetchCal(CALENDAR_IDS.igrejinha)
                ]);
                const allCalEvents = [
                    ...evTeat.map(e => ({ ...e, _calNome: 'Teatro Carmen Fossari' })),
                    ...evIgrej.map(e => ({ ...e, _calNome: 'Igrejinha da UFSC' }))
                ];

                const normalizar = (s) => (s||'').toLowerCase()
                    .normalize('NFD').replace(/[\u0300-\u036f]/g,'')
                    .replace(/[^a-z0-9\s]/g,'').replace(/\s+/g,' ').trim();

                // Similaridade Jaccard entre dois conjuntos de palavras ≥3 chars
                const jaccardSim = (a, b) => {
                    const wa = new Set(a.split(' ').filter(w => w.length >= 3));
                    const wb = new Set(b.split(' ').filter(w => w.length >= 3));
                    if (wa.size === 0 || wb.size === 0) return 0;
                    const inter = [...wa].filter(w => wb.has(w)).length;
                    const union = new Set([...wa, ...wb]).size;
                    return inter / union;
                };
                // Detecta numerais romanos simples (I a XX) para exigir correspondência exata
                const romanoRe = /^(I{1,3}|IV|V|VI{1,3}|IX|X{1,2}|XI{1,3}|XIV|XV|XVI{1,3}|XIX|XX)$/i;
                const extrairRomano = (s) => {
                    const m = s.split(' ').find(w => romanoRe.test(w));
                    return m ? m.toUpperCase() : null;
                };

                for (const u of legadas) {
                    const nomeEvento = normalizar(u.primeiraEtapa.evento);
                    if (!nomeEvento || nomeEvento.length < 5) continue;

                    const romanoInscricao = extrairRomano(u.primeiraEtapa.evento || '');

                    // Palavras longas e específicas do nome da inscrição (≥7 chars)
                    const palavrasLongas = nomeEvento.split(' ').filter(w => w.length >= 7);

                    const matches = allCalEvents.filter(e => {
                        const titulo = normalizar(e.summary || '');
                        if (!titulo) return false;
                        const sim = jaccardSim(nomeEvento, titulo);
                        if (sim < 0.30) return false;
                        // Se a inscrição tem numeral romano, exige que o calendário também tenha o mesmo
                        if (romanoInscricao) {
                            const romanoEvt = extrairRomano(e.summary || '');
                            if (romanoEvt && romanoEvt !== romanoInscricao) return false;
                        }
                        // Se a inscrição tem palavras longas (≥7 chars), exige que pelo menos
                        // uma delas apareça no título do evento — evita falsos positivos com
                        // títulos genéricos curtos como "Teatro 8 ano", "Cineclube 757", etc.
                        if (palavrasLongas.length > 0) {
                            const temPalavraLonga = palavrasLongas.some(p => titulo.includes(p));
                            if (!temPalavraLonga) return false;
                        }
                        return true;
                    });

                    if (matches.length > 0) {
                        const calDates = matches.map(e => {
                            const ini = e.start.dateTime || e.start.date;
                            const fim = e.end.dateTime || e.end.date;
                            const d = ini.split('T')[0];
                            const hIni = ini.includes('T') ? ini.split('T')[1].substring(0,5) : '';
                            const hFim = fim && fim.includes('T') ? fim.split('T')[1].substring(0,5) : '';
                            return {
                                data: d,
                                horario: hIni && hFim ? `${hIni} às ${hFim}` : (hIni || ''),
                                resumo: e.summary || '',
                                local: e._calNome
                            };
                        });
                        u.primeiraEtapa.calendarDates = calDates;
                    }
                }
            } catch (calLookupErr) {
                console.warn('⚠️ [Calendar] Falha ao enriquecer legadas:', calLookupErr.message);
            }
        }

        // Filtrar registros que estao na Blacklist
        const blacklist = await getBlacklist();
        const arquivadas = await getArchiveRecords();
        const idsArquivados = arquivadas
            .filter(item => item?.archiveStatus === 'archived')
            .flatMap(item => [item.id, item.legacyId].filter(Boolean).map(String));
        const ocultas = new Set([...blacklist.map(String), ...idsArquivados]);
        const unificadosFiltrados = unificados.filter(u => {
            const id = u.primeiraEtapa.id;
            // Aceita também o ID antigo para não reexibir registros legados
            // que já haviam sido ocultados antes da geração individual.
            const legacyId = u.primeiraEtapa.legacyId;
            return id
                && !ocultas.has(String(id))
                && (!legacyId || !ocultas.has(String(legacyId)));
        });

        console.log(`[DEBUG] Gerados ${unificados.length} registros unificados. ${blacklist.length} filtrados pela Blacklist.`);
        const registrosResposta = incluirArquivadas ? unificados : unificadosFiltrados;
        if (!incluirArquivadas) {
            for (const registro of registrosResposta) {
                const inscricao = registro.primeiraEtapa;
                if (!inscricao?.isLegada) continue;
                const primeiroEvento = obterInicioDoPrimeiroEvento(inscricao);
                if (primeiroEvento && await divulgacaoInstitucionalEnviada(inscricao, primeiroEvento)) {
                    inscricao.divulgacaoInstitucional = { enviado: true };
                }
            }
        }
        res.json(registrosResposta);
    } catch (error) {
        console.error('[DEBUG] Erro ao gerar dados unificados:', error);
        res.status(500).json({ error: 'Erro ao gerar dados unificados' });
    }
});

// Rota para adicionar um ID a Blacklist (exclusao visual)
app.post('/api/admin/blacklist/:id', async (req, res) => {
    const { id } = req.params;
    try {
        if (!id || id === 'undefined') {
            return res.status(400).json({ success: false, error: 'ID nao fornecido' });
        }
        const success = await addToBlacklist(id);
        res.json({ success, message: 'Registro adicionado a lista de exclusao' });
    } catch (error) {
        console.error('Erro ao adicionar a Blacklist:', error.message);
        res.status(500).json({ success: false, error: 'Erro ao adicionar a Blacklist' });
    }
});

app.delete('/api/admin/excluir/:email', async (req, res) => {
    const { email } = req.params;
    const success = await deleteAgendamentoByEmail(email);
    res.json({ success });
});

// Exclusão em lote: processa sequencialmente para evitar disputas entre
// leituras/gravações do Redis quando várias inscrições são removidas juntas.
app.delete('/api/agendamentos-selecionados', async (req, res) => {
    const senhaFornecida = String(req.body?.password || req.headers['x-admin-password'] || '');
    const senhaAdmin = obterSenhaAdminConfigurada();
    if (!senhaAdmin) {
        return res.status(503).json({ success: false, error: 'Senha administrativa não configurada no ambiente.' });
    }
    if (!senhaFornecida || senhaFornecida !== senhaAdmin) {
        return res.status(403).json({ success: false, error: 'Senha administrativa incorreta.' });
    }
    const removerDoArquivo = req.body?.removerDoArquivo === true;

    const entradas = Array.isArray(req.body?.inscricoes) ? req.body.inscricoes : [];
    let ids;
    if (entradas.length > 0) {
        ids = [...new Map(entradas
            .filter(item => item?.id && item.id !== 'undefined' && item.id !== 'null')
            .map(item => [String(item.id), item])).values()];
    } else if (Array.isArray(req.body?.ids)) {
        ids = [...new Set(req.body.ids
            .map(String)
            .filter(id => id && id !== 'undefined' && id !== 'null'))]
            .map(id => ({ id }));
    } else {
        ids = [];
    }
    if (ids.length === 0) {
        return res.status(400).json({ success: false, error: 'Nenhum ID fornecido' });
    }

    let archiveLockToken = null;
    if (removerDoArquivo) {
        if (!redis) {
            return res.status(503).json({ success: false, error: 'Armazenamento de inscrições indisponível.' });
        }
        archiveLockToken = randomUUID();
        const locked = await redis.set(ARQUIVAMENTO_LOCK_KEY, archiveLockToken, { nx: true, ex: 600 });
        if (!locked) {
            return res.status(409).json({
                success: false,
                error: 'O arquivo está sendo atualizado. Tente excluir novamente em instantes.'
            });
        }
    }

    const falhas = [];
    let registrosRemovidosDoArquivo = 0;
    let erroAtualizacaoArquivo = '';
    try {
        for (const entrada of ids) {
            const id = String(entrada.id);
            try {
                const agendamentos = await getAgendamentos();
                const agendamento = agendamentos.find(a => String(a.id) === id);
                if (!agendamento) {
                    const datasCalendario = Array.isArray(entrada.calendarDates) ? entrada.calendarDates : [];
                    if (removerDoArquivo && datasCalendario.length === 0) {
                        falhas.push(id);
                        console.warn(`⚠️ [Exclusão do arquivo] Dados de calendário indisponíveis para o ID ${id}; registro preservado.`);
                        continue;
                    }
                    if (datasCalendario.length > 0) {
                        if (!googleAuthClient) await initGoogleAuth();
                        await deleteLegacyCalendarEvents(entrada);
                    }
                    // Mantém o mesmo comportamento da exclusão individual para
                    // registros legados que existem apenas na planilha.
                    await addToBlacklist(id);
                    continue;
                }
                const resultado = await deleteAgendamentoById(agendamento.id);
                if (resultado === false) falhas.push(id);
            } catch (error) {
                falhas.push(id);
                console.error(`❌ [Exclusão em lote] Erro no ID ${id}:`, error.message);
            }
        }

        if (removerDoArquivo) {
            const falhasSet = new Set(falhas);
            const entradasExcluidas = ids.filter(entrada => !falhasSet.has(String(entrada.id)));
            if (entradasExcluidas.length) {
                try {
                    const arquivadas = await getArchiveRecords();
                    const restantes = filtrarRegistrosArquivadosExcluidos(arquivadas, entradasExcluidas);
                    registrosRemovidosDoArquivo = arquivadas.length - restantes.length;
                    if (registrosRemovidosDoArquivo > 0) await atualizarInscricoesArquivadas(restantes);
                } catch (error) {
                    erroAtualizacaoArquivo = 'Cadastro excluído, mas não foi possível atualizar o Arquivo. Atualize a página e confira o resultado.';
                    for (const entrada of entradasExcluidas) {
                        const id = String(entrada.id);
                        if (!falhasSet.has(id)) {
                            falhasSet.add(id);
                            falhas.push(id);
                        }
                    }
                    console.error('❌ [Exclusão do arquivo] Falha ao atualizar os registros arquivados:', error.message);
                }
            }
        }

        console.log(`✅ [Exclusão em lote] Processados: ${ids.length}; falhas: ${falhas.length}`);
        res.json({
            success: falhas.length === 0,
            processados: ids.length,
            falhas,
            registrosRemovidosDoArquivo,
            ...(erroAtualizacaoArquivo ? { error: erroAtualizacaoArquivo } : {})
        });
    } finally {
        if (archiveLockToken) {
            const lockAtual = await redis.get(ARQUIVAMENTO_LOCK_KEY).catch(() => null);
            if (String(lockAtual || '') === archiveLockToken) {
                await redis.del(ARQUIVAMENTO_LOCK_KEY).catch(() => null);
            }
        }
    }
});

// Exclusão por ID. A rota /api/admin/inscricoes/:id é a preferida no Vercel,
// pois passa pelo agrupamento de funções administrativas; a rota antiga é
// mantida para compatibilidade com instalações anteriores.
async function excluirAgendamentoPorId(req, res) {
    const { id } = req.params;
    try {
        if (!id || id === 'undefined') {
            return res.status(400).json({ success: false, error: 'ID não fornecido' });
        }

        const senhaFornecida = String(req.body?.password || req.headers['x-admin-password'] || '');
        const senhaAdmin = obterSenhaAdminConfigurada();
        if (!senhaAdmin || !senhaFornecida || senhaFornecida !== senhaAdmin) {
            const session = await findEvaluatorSession(req);
            if (session.status === 'unavailable') {
                return res.status(503).json({ success: false, error: 'Armazenamento de sessões indisponível.' });
            }
            if (session.status !== 'authenticated') {
                return res.status(401).json({ success: false, error: 'Sessão de avaliador inválida ou expirada.' });
            }
            if (!isSameOriginRequest(req)) {
                return res.status(403).json({ success: false, error: 'Origem da solicitação não autorizada.' });
            }
            if (!canDeleteInscricoes(session.evaluator)) {
                return res.status(403).json({ success: false, error: 'Este avaliador não tem permissão para excluir inscrições.' });
            }
        }

        const agendamentos = await getAgendamentos();
        // Parâmetros de URL são strings; comparar de forma normalizada evita
        // tratar uma inscrição válida como Forms-only quando o ID foi salvo
        // como número no Redis.
        const agendamento = agendamentos.find(a => String(a.id) === String(id));

        if (agendamento) {
            const resultado = await deleteAgendamentoById(agendamento.id);
            res.json({
                success: resultado !== false,
                eventosFalhos: resultado?.eventosFalhos || 0,
                falhaAoRemoverAvaliacoes: Boolean(resultado?.falhaAoRemoverAvaliacoes),
                message: resultado?.eventosFalhos
                    ? 'Inscrição removida, mas alguns eventos não puderam ser excluídos do Google Calendar.'
                    : resultado?.falhaAoRemoverAvaliacoes
                        ? 'Inscrição removida, mas as avaliações associadas não puderam ser limpas.'
                        : undefined
            });
        } else {
            // Registro não encontrado no Redis (Forms-only ou legado):
            // adicionar à blacklist para que não reapareça via Sheets
            console.log(`⚠️ [Exclusão] Registro não encontrado no Redis — adicionando à blacklist: ${id}`);
            await addToBlacklist(id);
            let falhaAoRemoverAvaliacoes = false;
            if (assessmentStore) {
                try {
                    await assessmentStore.deleteByInscription(id);
                } catch (error) {
                    falhaAoRemoverAvaliacoes = true;
                    console.error(`⚠️ [Avaliações] Não foi possível limpar a inscrição ${id}:`, error.message);
                }
            }
            res.json({
                success: true,
                falhaAoRemoverAvaliacoes,
                message: falhaAoRemoverAvaliacoes
                    ? 'Registro ocultado, mas as avaliações associadas não puderam ser limpas.'
                    : 'Registro ocultado da visualização'
            });
        }
    } catch (error) {
        console.error('❌ Erro ao deletar agendamento:', error.message);
        res.status(500).json({ success: false, error: 'Erro ao deletar agendamento' });
    }
}

app.delete('/api/admin/inscricoes/:id', excluirAgendamentoPorId);
app.delete('/api/agendamentos/:id', excluirAgendamentoPorId);

// Rota para exclusão geral de todos os agendamentos
app.delete('/api/admin/excluir-tudo', async (req, res) => {
    try {
        const senhaFornecida = String(req.body?.password || req.headers['x-admin-password'] || '');
        const senhaAdmin = obterSenhaAdminConfigurada();
        if (!senhaAdmin) {
            return res.status(503).json({ success: false, error: 'Senha administrativa não configurada no ambiente.' });
        }
        if (!senhaFornecida || senhaFornecida !== senhaAdmin) {
            return res.status(403).json({ success: false, error: 'Senha administrativa incorreta.' });
        }

        if (!googleAuthClient) await initGoogleAuth();

        // === AUDITORIA: registrar quem disparou a exclusão geral ===
        const auditTimestamp = new Date().toISOString();
        const auditIp = (req.headers['x-forwarded-for']
            || req.connection?.remoteAddress
            || req.socket?.remoteAddress
            || req.ip
            || 'unknown').toString().split(',')[0].trim();
        const auditUserAgent = req.headers['user-agent'] || 'unknown';
        console.log('🚨 [AUDITORIA] [Exclusão Geral] DISPARADA');
        console.log(`   ↳ Timestamp: ${auditTimestamp}`);
        console.log(`   ↳ IP: ${auditIp}`);
        console.log(`   ↳ User-Agent: ${auditUserAgent}`);

        // Obter todos os agendamentos
        const agendamentos = await getAgendamentos();
        console.log(`🗑️ [Exclusão Geral] Iniciando limpeza de ${agendamentos.length} agendamentos...`);

        // Responder imediatamente ao cliente para evitar timeout
        res.json({
            success: true,
            message: 'Limpeza iniciada. O processo está sendo executado em segundo plano. Atualize a página em alguns segundos.'
        });

        // Processar a exclusão em segundo plano
        (async () => {
            try {
                let eventosDeletedos = 0;
                let eventosFalhos = 0;
                const batchSize = 3;            // 3 deletes em paralelo
                const delayEntreBatches = 400;  // 400ms entre batches (evita rate limit)
                const maxRetries = 5;
                const nomesEtapas = { ensaio: 'Ensaio', montagem: 'Montagem', evento: 'Evento', desmontagem: 'Desmontagem' };

                const sleep = (ms) => new Promise(r => setTimeout(r, ms));

                const deleteComRetry = async (calId, eventId, nomeCal) => {
                    let tentativa = 0;
                    while (tentativa < maxRetries) {
                        try {
                            await calendar.events.delete({ auth: googleAuthClient, calendarId: calId, eventId });
                            return true;
                        } catch (error) {
                            const msg = error.message || '';
                            const code = error.code || error.response?.status;
                            const isRateLimit = code === 403 || code === 429 || /rate limit|quota/i.test(msg);
                            if (isRateLimit && tentativa < maxRetries - 1) {
                                const backoff = 1000 * Math.pow(2, tentativa);
                                await sleep(backoff);
                                tentativa++;
                                continue;
                            }
                            console.warn(`⚠️ [${nomeCal}] Falha ao deletar ${eventId}:`, msg);
                            return false;
                        }
                    }
                    return false;
                };

                // Agrupar agendamentos pelo calendário e listar eventos de cada calendário UMA vez.
                // Evita chamar events.list repetidamente.
                const agendamentosPorCal = {};
                for (const ag of agendamentos) {
                    const calId = ag.calendarId || CALENDAR_IDS[ag.local] || CALENDAR_IDS.teatro;
                    if (!agendamentosPorCal[calId]) agendamentosPorCal[calId] = [];
                    agendamentosPorCal[calId].push(ag);
                }

                for (const [calId, ags] of Object.entries(agendamentosPorCal)) {
                    const nomeCal = Object.entries(CALENDAR_IDS).find(([, v]) => v === calId)?.[0] || calId;
                    try {
                        const listResp = await calendar.events.list({
                            auth: googleAuthClient,
                            calendarId: calId,
                            maxResults: 2500,
                            singleEvents: true
                        });
                        const allEvents = listResp.data.items || [];

                        // Coletar APENAS os eventos que pertencem às inscrições do sistema.
                        // Eventos novos são vinculados pelo ID da inscrição. Para
                        // eventos antigos, usamos uma correspondência legada
                        // somente quando ela é segura.
                        const eventosADeletar = [];
                        for (const ag of ags) {
                            if (!ag.etapas) continue;
                            for (const key of Object.keys(ag.etapas)) {
                                const itens = Array.isArray(ag.etapas[key]) ? ag.etapas[key] : [ag.etapas[key]];
                                itens.forEach((item, i) => {
                                    if (!item?.data || !item?.horario) return;
                                    const label = itens.length > 1 ? `${nomesEtapas[key]} ${i + 1}` : nomesEtapas[key];
                                    const eventSummary = `${label}: ${ag.evento}`;
                                    const horaInicio = String(item.horario).split(' às ')[0];
                                    const mesmoHorario = e => {
                                        const inicio = e.start?.dateTime || '';
                                        return e.summary === eventSummary
                                            && inicio.slice(0, 10) === item.data
                                            && inicio.includes('T')
                                            && inicio.split('T')[1].slice(0, 5) === horaInicio;
                                    };
                                    const matchesComId = allEvents.filter(e => {
                                        if (!mesmoHorario(e)) return false;
                                        const props = e.extendedProperties?.private || {};
                                        return String(props.dac_inscricao_id || '') === String(ag.id);
                                    });
                                    const matchesLegados = allEvents.filter(e => {
                                        if (!mesmoHorario(e)) return false;
                                        const props = e.extendedProperties?.private || {};
                                        if (props.dac_inscricao_id || props.dac_source !== 'sistema') return false;
                                        return (ag.email && e.description?.includes(ag.email))
                                            || e.description?.startsWith('Em análise\nLocal:');
                                    });
                                    const matches = matchesComId.length > 0
                                        ? matchesComId
                                        : matchesLegados.length === 1 ? matchesLegados : [];
                                    eventosADeletar.push(...matches);
                                });
                            }
                        }

                        // Dedup por id (pode ter batido em mais de uma etapa)
                        const unicos = Array.from(new Map(eventosADeletar.map(e => [e.id, e])).values());
                        console.log(`🗑️ [Exclusão Geral] [${nomeCal}] Deletando ${unicos.length} eventos (de ${ags.length} inscrições, total de ${allEvents.length} eventos no calendário)...`);

                        for (let i = 0; i < unicos.length; i += batchSize) {
                            const batch = unicos.slice(i, i + batchSize);
                            const results = await Promise.all(
                                batch.map(event => deleteComRetry(calId, event.id, nomeCal))
                            );
                            results.forEach(ok => ok ? eventosDeletedos++ : eventosFalhos++);
                            await sleep(delayEntreBatches);
                        }
                    } catch (calErr) {
                        console.warn(`⚠️ [Exclusão Geral] Falha no calendário ${nomeCal}:`, calErr.message);
                    }
                }

                if (eventosFalhos > 0) {
                    console.warn(`⚠️ [Exclusão Geral] ${eventosFalhos} eventos NÃO puderam ser deletados (ver erros acima).`);
                }

                // Limpar o Redis
                if (redis) {
                    await redis.del(AGENDAMENTOS_KEY);
                    console.log(`✅ [Exclusão Geral] Redis limpo com sucesso`);
                }

                // Limpar a Blacklist tambem
                await clearBlacklist();

                console.log(`✅ [Exclusão Geral] Concluído: ${eventosDeletedos} eventos removidos dos calendários, ${agendamentos.length} registros removidos do banco de dados`);
                console.log(`🚨 [AUDITORIA] [Exclusão Geral] FINALIZADA com sucesso (disparo: ${auditTimestamp}, IP: ${auditIp}, eventos: ${eventosDeletedos}, falhas: ${eventosFalhos}, inscrições: ${agendamentos.length})`);

                // Notificar admin por e-mail (falha aqui não afeta a operação principal)
                try {
                    const adminEmailRaw = process.env.ADMIN_EMAIL;
                    const adminEmails = adminEmailRaw
                        ? adminEmailRaw.split(/[,;]/).map(e => e.trim()).filter(Boolean)
                        : [];
                    if (adminEmails.length > 0) {
                        const dataHoraBr = new Date(auditTimestamp).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
                        const resultado = await sendEmail(
                            adminEmails,
                            '🚨 [DAC/UFSC] Exclusão Geral de Inscrições Executada',
                            `<div style="font-family: sans-serif; color: #333; max-width: 600px; margin: auto; border: 1px solid #eee; padding: 20px; border-radius: 10px;">
                                <h2 style="color: #c0392b; margin-top: 0;">⚠️ Exclusão Geral de Inscrições</h2>
                                <p>A operação <strong>"Excluir Tudo"</strong> foi executada com sucesso no sistema de agendamento DAC/UFSC.</p>
                                <hr style="border: 0; border-top: 1px solid #eee; margin: 16px 0;">
                                <table style="width: 100%; border-collapse: collapse; font-size: 14px;">
                                    <tr style="background: #f8f8f8;">
                                        <td style="padding: 8px 12px; font-weight: bold; width: 40%;">Data/Hora (Brasília)</td>
                                        <td style="padding: 8px 12px;">${dataHoraBr}</td>
                                    </tr>
                                    <tr>
                                        <td style="padding: 8px 12px; font-weight: bold;">IP de Origem</td>
                                        <td style="padding: 8px 12px; font-family: monospace;">${auditIp}</td>
                                    </tr>
                                    <tr style="background: #f8f8f8;">
                                        <td style="padding: 8px 12px; font-weight: bold;">User-Agent</td>
                                        <td style="padding: 8px 12px; font-size: 12px; word-break: break-all;">${auditUserAgent}</td>
                                    </tr>
                                    <tr>
                                        <td style="padding: 8px 12px; font-weight: bold;">Inscrições removidas</td>
                                        <td style="padding: 8px 12px;">${agendamentos.length}</td>
                                    </tr>
                                    <tr style="background: #f8f8f8;">
                                        <td style="padding: 8px 12px; font-weight: bold;">Eventos do calendário deletados</td>
                                        <td style="padding: 8px 12px;">${eventosDeletedos}</td>
                                    </tr>
                                    <tr>
                                        <td style="padding: 8px 12px; font-weight: bold;">Falhas na exclusão de eventos</td>
                                        <td style="padding: 8px 12px; color: ${eventosFalhos > 0 ? '#c0392b' : '#27ae60'};">${eventosFalhos}</td>
                                    </tr>
                                </table>
                                <hr style="border: 0; border-top: 1px solid #eee; margin: 16px 0;">
                                <p style="font-size: 13px; color: #777;">Se você não reconhece esta ação, altere a senha do painel administrativo imediatamente.</p>
                                <p style="margin-bottom: 0;">Atenciosamente,<br><strong>Sistema DAC/UFSC</strong></p>
                            </div>`
                        );
                        if (resultado) {
                            console.log(`📧 [AUDITORIA] E-mail de notificação enviado ao(s) admin(s): ${adminEmails.join(', ')}`);
                        } else {
                            console.error(`⚠️ [AUDITORIA] Falha ao enviar e-mail de notificação ao(s) admin(s): sendEmail retornou null (verificar BREVO_API_KEY e logs anteriores)`);
                        }
                    } else {
                        console.warn('⚠️ [AUDITORIA] ADMIN_EMAIL não configurado — e-mail de notificação não enviado');
                    }
                } catch (emailErr) {
                    console.error('⚠️ [AUDITORIA] Falha ao enviar e-mail de notificação ao admin:', emailErr.message);
                }
            } catch (error) {
                console.error('❌ Erro na exclusão geral em segundo plano:', error.message);
            }
        })();
    } catch (error) {
        console.error('❌ Erro ao iniciar exclusão geral:', error.message);
        res.status(500).json({ success: false, error: 'Erro ao iniciar exclusão geral' });
    }
});

// ============================================================
// T001 — AUTENTICAÇÃO ADMIN E AVALIADORES
// ============================================================

app.post('/api/auth/admin', (req, res) => {
    const { password } = req.body;
    const adminPassword = obterSenhaAdminConfigurada();
    if (!adminPassword) {
        return res.status(503).json({
            success: false,
            message: 'A senha de administrador precisa ser configurada no ambiente antes de liberar o painel.'
        });
    }
    if (!password) return res.status(400).json({ error: 'Senha obrigatória.' });
    if (password === adminPassword) {
        const sessionToken = createAdminSessionToken(adminPassword);
        res.cookie(ADMIN_SESSION_COOKIE, sessionToken, {
            ...getEvaluatorCookieOptions(req),
            maxAge: ADMIN_SESSION_TTL_SECONDS * 1000
        });
        res.json({ success: true, message: 'Acesso de administrador autorizado.' });
    } else {
        res.status(403).json({ success: false, message: 'Senha incorreta.' });
    }
});

app.post('/api/auth/admin/logout', (req, res) => {
    res.clearCookie(ADMIN_SESSION_COOKIE, getEvaluatorCookieOptions(req));
    res.json({ success: true });
});

app.get('/api/auth/admin/session', (req, res) => {
    const password = obterSenhaAdminConfigurada();
    if (!password) {
        return res.status(503).json({ error: 'A senha administrativa não está configurada no ambiente de produção.' });
    }
    if (!verifyAdminSessionToken(password, getAdminSessionCookie(req))) {
        res.clearCookie(ADMIN_SESSION_COOKIE, getEvaluatorCookieOptions(req));
        return res.status(401).json({ error: 'Sessão administrativa inválida ou expirada.' });
    }
    res.json({ success: true });
});

app.post('/api/auth/viewer', async (req, res) => {
    const { email, password } = req.body;
    if (!email || !password) return res.status(400).json({ error: 'E-mail e senha obrigatórios.' });
    try {
        const raw = redis ? await redis.get('avaliadores') : null;
        const avaliadores = parseRedisValue(raw) || [];
        const emailNormalizado = normalizeEvaluatorEmail(email);
        const av = avaliadores.find(a => String(a.email || '').trim().toLowerCase() === emailNormalizado);
        if (!av) return res.status(403).json({ success: false, message: 'E-mail não encontrado na lista de avaliadores.' });
        const senhaCorreta = String(av.senha || '');
        if (!senhaCorreta) return res.status(403).json({ success: false, message: 'Este avaliador ainda não possui senha individual. Solicite ao administrador que remova e cadastre o e-mail novamente.' });
        if (String(password) === senhaCorreta) {
            const sessionToken = await createEvaluatorSession(redis, emailNormalizado, av.id);
            res.cookie(EVALUATOR_SESSION_COOKIE, sessionToken, {
                ...getEvaluatorCookieOptions(req),
                maxAge: EVALUATOR_SESSION_TTL_SECONDS * 1000
            });
            res.json({
                success: true,
                email: av.email,
                nome: av.nome || av.email,
                podeExcluirInscricoes: canDeleteInscricoes(av),
                somenteLeitura: isReadOnlyEvaluator(av)
            });
        } else {
            res.status(403).json({ success: false, message: 'Senha incorreta.' });
        }
    } catch (e) {
        res.status(500).json({ error: 'Erro interno.' });
    }
});

app.get('/api/auth/viewer/session', async (req, res) => {
    try {
        const session = await findEvaluatorSession(req);
        if (session.status === 'unavailable') {
            return res.status(503).json({ error: 'Armazenamento de sessões indisponível.' });
        }
        if (session.status !== 'authenticated') {
            res.clearCookie(EVALUATOR_SESSION_COOKIE, getEvaluatorCookieOptions(req));
            return res.status(401).json({ error: 'Sessão de avaliador inválida ou expirada.' });
        }
        const evaluator = session.evaluator;
        res.json({
            success: true,
            email: evaluator.email,
            nome: evaluator.nome || evaluator.email,
            podeExcluirInscricoes: canDeleteInscricoes(evaluator),
            somenteLeitura: isReadOnlyEvaluator(evaluator)
        });
    } catch (error) {
        console.error('❌ Erro ao validar sessão do avaliador:', error.message);
        res.status(500).json({ error: 'Não foi possível validar a sessão do avaliador.' });
    }
});

app.post('/api/auth/viewer/logout', async (req, res) => {
    try {
        await revokeEvaluatorSession(redis, getEvaluatorSessionCookie(req));
        res.clearCookie(EVALUATOR_SESSION_COOKIE, getEvaluatorCookieOptions(req));
        res.json({ success: true });
    } catch (error) {
        console.error('❌ Erro ao encerrar sessão do avaliador:', error.message);
        res.clearCookie(EVALUATOR_SESSION_COOKIE, getEvaluatorCookieOptions(req));
        res.status(500).json({ success: false, error: 'Não foi possível encerrar a sessão do avaliador.' });
    }
});
// ============================================================
// T003 — SISTEMA DE AVALIAÇÃO: AVALIADORES
// ============================================================

app.get('/api/evaluators', async (req, res) => {
    try {
        const raw = redis ? await redis.get('avaliadores') : null;
        const lista = parseRedisValue(raw) || [];
        res.json(lista.map(({ id, email, nome, podeExcluirInscricoes, somenteLeitura }) => ({
            id,
            email,
            nome,
            podeExcluirInscricoes: podeExcluirInscricoes === true,
            somenteLeitura: somenteLeitura === true
        })));
    } catch (e) {
        res.status(500).json({ error: 'Erro ao buscar avaliadores.' });
    }
});

app.post('/api/evaluators', async (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const nome = String(req.body?.nome || '').trim();
    if (!email) return res.status(400).json({ error: 'E-mail obrigatório.' });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'E-mail inválido.' });
    if (!redis) return res.status(503).json({ error: 'Armazenamento de avaliadores indisponível.' });
    try {
        const raw = await redis.get('avaliadores');
        const lista = parseRedisValue(raw) || [];
        if (lista.some(a => String(a.email || '').trim().toLowerCase() === email)) {
            return res.status(409).json({ error: 'Este e-mail já está cadastrado como avaliador. Remova-o antes de cadastrar novamente.' });
        }
        const senha = gerarSenhaAvaliador();
        const nomeFinal = nome || email;
        const novo = {
            id: `av_${Date.now()}_${randomInt(100000, 1000000)}`,
            email,
            nome: nomeFinal,
            senha,
            podeExcluirInscricoes: false
        };
        const listaAtualizada = [...lista, novo];
        await redis.set('avaliadores', listaAtualizada);
        const origem = obterOrigemPublicaTermo(req);
        const painelUrl = origem ? `${origem}/avaliador` : '';
        const html = `
        <div style='font-family:Arial,sans-serif;max-width:620px;margin:auto;border:1px solid #ddd;border-radius:12px;overflow:hidden;color:#333'>
            <div style='background:linear-gradient(135deg,#667eea,#764ba2);padding:24px 28px'>
                <h2 style='margin:0;color:#fff;font-size:20px'>Acesso ao Painel de Avaliadores</h2>
                <p style='margin:6px 0 0;color:rgba(255,255,255,.86);font-size:13px'>DAC — UFSC</p>
            </div>
            <div style='padding:26px 28px;font-size:14px;line-height:1.6'>
                <p>Olá, <strong>${escapeHtml(nomeFinal)}</strong>.</p>
                <p>Seu acesso individual ao Painel de Avaliadores foi criado.</p>
                <div style='background:#f5f3ff;border:1px solid #ddd6fe;border-radius:9px;padding:16px 18px;margin:20px 0'>
                    <p style='margin:0 0 8px'><strong>E-mail:</strong> ${escapeHtml(email)}</p>
                    <p style='margin:0'><strong>Senha individual:</strong> <span style='font-family:monospace;font-size:20px;letter-spacing:2px;color:#5b347f'>${escapeHtml(senha)}</span></p>
                </div>
                ${painelUrl ? `<p>Acesse o painel pelo link: <a href='${painelUrl}'>${painelUrl}</a></p>` : '<p>Acesse o Painel de Avaliadores do DAC para entrar.</p>'}
                <p>Guarde esta senha com segurança. Ela é exclusiva deste e-mail e não deve ser compartilhada.</p>
                <p style='font-size:12px;color:#777'>Se você perder a senha, solicite ao administrador que remova seu cadastro e faça um novo cadastro para gerar outra.</p>
            </div>
        </div>`;
        const enviado = await sendEmail(email, 'Acesso ao Painel de Avaliadores — DAC/UFSC', html);
        if (!enviado) {
            await redis.set('avaliadores', lista);
            return res.status(502).json({ error: 'Não foi possível enviar o e-mail com a senha. O avaliador não foi cadastrado.' });
        }
        res.json({ success: true, count: listaAtualizada.length, emailSent: true, evaluator: { id: novo.id, email: novo.email, nome: novo.nome } });
    } catch (e) {
        console.error('❌ Erro ao cadastrar avaliador:', e.message);
        res.status(500).json({ error: 'Erro ao cadastrar avaliador.' });
    }
});

app.patch('/api/evaluators', async (req, res) => {
    const id = String(req.body?.id || '').trim();
    const senhaFornecida = String(req.body?.password || '');
    const senhaAdmin = obterSenhaAdminConfigurada();
    if (!senhaAdmin) {
        return res.status(503).json({ success: false, error: 'Senha administrativa não configurada no ambiente.' });
    }
    if (!senhaFornecida || senhaFornecida !== senhaAdmin) {
        return res.status(403).json({ success: false, error: 'Senha administrativa incorreta.' });
    }
    if (!id) return res.status(400).json({ success: false, error: 'Identificador do avaliador obrigatório.' });
    const alterarExclusao = typeof req.body?.podeExcluirInscricoes === 'boolean';
    const alterarLeitura = typeof req.body?.somenteLeitura === 'boolean';
    if (!alterarExclusao && !alterarLeitura) {
        return res.status(400).json({ success: false, error: 'Informe a permissão a alterar.' });
    }
    if (!redis) return res.status(503).json({ success: false, error: 'Armazenamento de avaliadores indisponível.' });

    try {
        const lista = parseRedisValue(await redis.get('avaliadores')) || [];
        const indice = lista.findIndex(avaliador => String(avaliador?.id || '') === id);
        if (indice < 0) {
            return res.status(404).json({ success: false, error: 'Avaliador não encontrado.' });
        }

        const avaliadorAtualizado = { ...lista[indice] };
        if (alterarExclusao) avaliadorAtualizado.podeExcluirInscricoes = req.body.podeExcluirInscricoes;
        if (alterarLeitura) avaliadorAtualizado.somenteLeitura = req.body.somenteLeitura;
        lista[indice] = avaliadorAtualizado;
        await redis.set('avaliadores', lista);
        console.info(
            `[Avaliações] Permissões atualizadas para ${avaliadorAtualizado.email} (excluir inscrições: ${avaliadorAtualizado.podeExcluirInscricoes === true}; somente leitura: ${avaliadorAtualizado.somenteLeitura === true}).`
        );
        res.json({
            success: true,
            evaluator: {
                id: avaliadorAtualizado.id,
                email: avaliadorAtualizado.email,
                nome: avaliadorAtualizado.nome,
                podeExcluirInscricoes: avaliadorAtualizado.podeExcluirInscricoes,
                somenteLeitura: avaliadorAtualizado.somenteLeitura === true
            }
        });
    } catch (error) {
        console.error('❌ Erro ao atualizar permissão do avaliador:', error.message);
        res.status(500).json({ success: false, error: 'Não foi possível atualizar a permissão do avaliador.' });
    }
});

const removerAvaliador = async (req, res, idRecebido) => {
    const id = String(idRecebido || '').trim();
    if (!id || id === 'undefined' || id === 'null') {
        return res.status(400).json({ success: false, error: 'Identificador do avaliador é obrigatório.' });
    }
    if (!redis) {
        return res.status(503).json({ success: false, error: 'Armazenamento de avaliadores indisponível.' });
    }
    try {
        const raw = await redis.get('avaliadores');
        const lista = parseRedisValue(raw) || [];
        const filtrada = lista.filter(a => a.id !== id);
        if (filtrada.length === lista.length) {
            return res.status(404).json({ success: false, error: 'Avaliador não encontrado. Atualize a lista e tente novamente.' });
        }
        await redis.set('avaliadores', filtrada);
        res.json({ success: true, deletedId: id, count: filtrada.length });
    } catch (e) {
        res.status(500).json({ error: 'Erro ao remover avaliador.' });
    }
};

// O endpoint sem segmento dinâmico é necessário na Vercel: a configuração
// atual encaminha /api/evaluators, mas devolve NOT_FOUND antes do Express para
// /api/evaluators/:id. O endpoint dinâmico permanece para uso local.
app.delete('/api/evaluators', async (req, res) => {
    await removerAvaliador(req, res, req.query?.id || req.body?.id);
});

app.delete('/api/evaluators/:id', async (req, res) => {
    await removerAvaliador(req, res, req.params.id);
});

// ============================================================
// T003 — SISTEMA DE AVALIAÇÃO: CRITÉRIOS
// ============================================================

const CRITERIOS_DEFAULT = [
    { id: 'A', nome: 'Qualidade Artística', peso: 1 },
    { id: 'B', nome: 'Relevância Cultural', peso: 1 },
    { id: 'C', nome: 'Acessibilidade', peso: 1 },
    { id: 'D', nome: 'Viabilidade Técnica', peso: 1 }
];
const RUBRICA_NIVEL_ID = '__nivel_avaliacao';
// Correção ortográfica dos nomes dos níveis da rubrica.
// Os nomes vivem no Redis (chave 'criterios'), editáveis no painel do admin,
// e não no código — por isso a correção é aplicada na leitura e na gravação
// da API, e o valor corrigido é persistido de volta no Redis.
const CORRECOES_NOMES_CRITERIOS = {
    'Não etende ao critério': 'Não atende ao critério'
};
function normalizarNomesCriterios(criterios) {
    if (!Array.isArray(criterios)) return criterios;
    return criterios.map(c => {
        if (!c || typeof c !== 'object') return c;
        const nome = typeof c.nome === 'string' ? c.nome.trim() : c.nome;
        const corrigido = CORRECOES_NOMES_CRITERIOS[nome];
        return corrigido ? { ...c, nome: corrigido } : c;
    });
}
const RUBRICA_NIVEL_CHAVES = [
    '__nivel_avaliacao',
    '__nivel_avaliacao_812',
    '__nivel_avaliacao_813',
    '__nivel_avaliacao_814',
    '__nivel_avaliacao_815',
    '__nivel_avaliacao_818'
];
function ehRubricaDeNiveis(criterios) {
    if (!Array.isArray(criterios) || criterios.length !== 3) return false;
    const pesos = criterios.map(c => Number(c?.peso));
    return pesos.every(Number.isFinite) && [0, 1, 2].every(valor => pesos.includes(valor));
}

function normalizarSnapshotAvaliacao(snapshot) {
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return null;
    const texto = valor => String(valor ?? '').trim().slice(0, 200);
    const numeroProposta = snapshot.numeroProposta
        ?? snapshot.numeroInscricao
        ?? snapshot.numeroDaProposta
        ?? snapshot.proposalNumber;
    const resultado = {
        evento: texto(snapshot.evento),
        nome: texto(snapshot.nome),
        numeroProposta: texto(numeroProposta),
        localNome: texto(snapshot.localNome)
    };
    return Object.values(resultado).some(Boolean) ? resultado : null;
}

app.get('/api/criteria', async (req, res) => {
    try {
        const raw = redis ? await redis.get('criterios') : null;
        const lista = parseRedisValue(raw) || CRITERIOS_DEFAULT;
        const corrigida = normalizarNomesCriterios(lista);
        if (redis && JSON.stringify(corrigida) !== JSON.stringify(lista)) {
            try { await redis.set('criterios', corrigida); } catch {}
        }
        res.json(corrigida);
    } catch (e) {
        res.json(normalizarNomesCriterios(CRITERIOS_DEFAULT));
    }
});

app.post('/api/criteria', async (req, res) => {
    const { criteria } = req.body;
    if (!Array.isArray(criteria)) return res.status(400).json({ error: 'Lista de critérios inválida.' });
    try {
        const corrigida = normalizarNomesCriterios(criteria);
        if (redis) await redis.set('criterios', corrigida);
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ error: 'Erro ao salvar critérios.' });
    }
});

const RUBRICA_TITULOS_KEY = 'rubrica_titulos';
const RUBRICA_TITULOS_DEFAULT = {
    __nivel_avaliacao: '8.1.1 Caráter artístico-cultural da proposta conforme descrito no item 5.5 deste edital.',
    __nivel_avaliacao_812: '8.1.2 Viabilidade técnica e adequação da proposta ao espaço público requerido.',
    __nivel_avaliacao_813: '8.1.3. Experiência do proponente no desenvolvimento de ações relacionadas ao projeto inscrito.',
    __nivel_avaliacao_814: '8.1.4. Relevância cultural e impacto social.',
    __nivel_avaliacao_815: '8.1.5. Gratuidade.',
    __nivel_avaliacao_818: '8.1.8. Utilização, por parte do (a) proponente, de recursos de acessibilidade comunicacional que possam contribuir com a ampliação do acesso e da inclusão.'
};

function normalizarTitulosCriterios(raw) {
    const parsed = parseRedisValue(raw);
    const resultado = { ...RUBRICA_TITULOS_DEFAULT };
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return resultado;
    for (const chave of RUBRICA_NIVEL_CHAVES) {
        const valor = typeof parsed[chave] === 'string' ? parsed[chave].trim().slice(0, 500) : '';
        if (valor) resultado[chave] = valor;
    }
    return resultado;
}

app.get('/api/criteria/titles', async (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    try {
        const raw = redis ? await redis.get(RUBRICA_TITULOS_KEY) : null;
        res.json(normalizarTitulosCriterios(raw));
    } catch (e) {
        res.json({ ...RUBRICA_TITULOS_DEFAULT });
    }
});

app.patch('/api/criteria/titles', async (req, res) => {
    if (!isSameOriginRequest(req)) {
        return res.status(403).json({ success: false, error: 'Origem da solicitação não autorizada.' });
    }
    const session = await findEvaluatorSession(req);
    if (session.status === 'unavailable') {
        return res.status(503).json({ success: false, error: 'Armazenamento de sessões indisponível.' });
    }
    if (session.status !== 'authenticated') {
        return res.status(401).json({ success: false, error: 'Sessão de avaliador inválida ou expirada. Entre novamente.' });
    }
    if (!canDeleteInscricoes(session.evaluator)) {
        return res.status(403).json({ success: false, error: 'Sem permissão para editar os títulos dos critérios.' });
    }

    const key = String(req.body?.key || '').trim();
    const title = typeof req.body?.title === 'string' ? req.body.title.trim().slice(0, 500) : '';
    if (!RUBRICA_NIVEL_CHAVES.includes(key)) {
        return res.status(400).json({ success: false, error: 'Critério inválido.' });
    }
    if (!title) {
        return res.status(400).json({ success: false, error: 'O título do critério não pode ficar vazio.' });
    }
    if (!redis) {
        return res.status(503).json({ success: false, error: 'Armazenamento indisponível.' });
    }

    try {
        const atuais = normalizarTitulosCriterios(await redis.get(RUBRICA_TITULOS_KEY));
        const atualizados = { ...atuais, [key]: title };
        await redis.set(RUBRICA_TITULOS_KEY, atualizados);
        console.info(`[Avaliações] Título do critério ${key} atualizado por ${session.evaluator.email}.`);
        return res.json({ success: true, titles: atualizados });
    } catch (e) {
        console.error('❌ Erro ao salvar título do critério:', e.message);
        return res.status(500).json({ success: false, error: 'Não foi possível salvar o título do critério.' });
    }
});

const RUBRICA_CUSTOM_KEY = 'rubrica_criterios_extras';
const RUBRICA_CUSTOM_PREFIX = '__nivel_avaliacao_custom_';
// Texto e blocos de dados dos critérios padrão (8.1.x), editáveis na aba
// Critérios como os critérios novos. Só ficam salvas as personalizações:
// sem entrada para um critério, valem o texto vazio e o bloco padrão dele.
const RUBRICA_DETALHES_KEY = 'rubrica_criterios_detalhes';

function normalizarDetalhesCriterios(raw) {
    const parsed = parseRedisValue(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const resultado = {};
    for (const key of RUBRICA_NIVEL_CHAVES) {
        const item = parsed[key];
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const texto = typeof item.texto === 'string' ? item.texto.trim().slice(0, 2000) : '';
        // Sem blocos guardados, o critério continua com o bloco padrão dele.
        const blocos = item.blocos !== undefined || item.bloco !== undefined
            ? normalizarBlocosCriterio(item.blocos ?? item.bloco)
            : undefined;
        resultado[key] = { texto, ...(blocos !== undefined ? { blocos } : {}) };
    }
    return resultado;
}

app.get('/api/criteria/details', async (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    try {
        const raw = redis ? await redis.get(RUBRICA_DETALHES_KEY) : null;
        res.json(normalizarDetalhesCriterios(raw));
    } catch (e) {
        res.json({});
    }
});

app.patch('/api/criteria/details', async (req, res) => {
    const evaluator = await requireAuthorizedCriterionEditor(req, res);
    if (!evaluator) return;

    const key = String(req.body?.key || '').trim();
    const texto = typeof req.body?.texto === 'string' ? req.body.texto.trim().slice(0, 2000) : undefined;
    const blocos = req.body?.blocos !== undefined || req.body?.bloco !== undefined
        ? normalizarBlocosCriterio(req.body?.blocos ?? req.body?.bloco)
        : undefined;
    if (!RUBRICA_NIVEL_CHAVES.includes(key)) {
        return res.status(400).json({ success: false, error: 'Critério inválido.' });
    }
    try {
        const atuais = normalizarDetalhesCriterios(await redis.get(RUBRICA_DETALHES_KEY));
        const anterior = atuais[key] || { texto: '' };
        const entrada = { texto: texto !== undefined ? texto : anterior.texto };
        if (blocos !== undefined) entrada.blocos = blocos;
        else if (anterior.blocos !== undefined) entrada.blocos = anterior.blocos;
        const atualizados = { ...atuais, [key]: entrada };
        await redis.set(RUBRICA_DETALHES_KEY, atualizados);
        console.info(`[Avaliações] Detalhes do critério ${key} atualizados por ${evaluator.email}.`);
        return res.json({ success: true, details: atualizados });
    } catch (e) {
        console.error('❌ Erro ao atualizar detalhes do critério:', e.message);
        return res.status(500).json({ success: false, error: 'Não foi possível salvar o texto/blocos do critério.' });
    }
});
// Blocos de dados da inscrição que um critério novo pode exibir. Cada bloco
// é o mesmo conjunto de dados que um critério padrão mostra (8.1.1 a 8.1.8).
const BLOCOS_DADOS_CRITERIO_IDS = ['destaque', 'viabilidade', 'documentos', 'relevancia', 'gratuidade', 'acessibilidade', 'projetos', 'cronograma'];

function normalizarCriteriosCustomizados(raw) {
    const parsed = parseRedisValue(raw);
    if (!Array.isArray(parsed)) return [];
    const vistos = new Set();
    const resultado = [];
    for (const item of parsed) {
        const key = String(item?.key || '').trim();
        const title = typeof item?.title === 'string' ? item.title.trim().slice(0, 500) : '';
        const texto = typeof item?.texto === 'string' ? item.texto.trim().slice(0, 2000) : '';
        const blocosOrigem = Array.isArray(item?.blocos) ? item.blocos : (typeof item?.bloco === 'string' ? [item.bloco] : []);
        const blocos = [...new Set(blocosOrigem.map(b => String(b || '').trim()).filter(b => BLOCOS_DADOS_CRITERIO_IDS.includes(b)))].slice(0, BLOCOS_DADOS_CRITERIO_IDS.length);
        if (!key.startsWith(RUBRICA_CUSTOM_PREFIX) || !/^[a-zA-Z0-9_]+$/.test(key)) continue;
        if (!title || vistos.has(key)) continue;
        vistos.add(key);
        resultado.push({ key, title, texto, bloco: blocos[0] || '', blocos });
    }
    return resultado;
}

function normalizarBlocosCriterio(valor) {
    if (Array.isArray(valor)) {
        return [...new Set(valor.map(b => String(b || '').trim()).filter(b => BLOCOS_DADOS_CRITERIO_IDS.includes(b)))].slice(0, BLOCOS_DADOS_CRITERIO_IDS.length);
    }
    if (typeof valor === 'string' && BLOCOS_DADOS_CRITERIO_IDS.includes(valor.trim())) return [valor.trim()];
    return [];
}

async function requireAuthorizedCriterionEditor(req, res) {
    if (!isSameOriginRequest(req)) {
        res.status(403).json({ success: false, error: 'Origem da solicitação não autorizada.' });
        return null;
    }
    const session = await findEvaluatorSession(req);
    if (session.status === 'unavailable') {
        res.status(503).json({ success: false, error: 'Armazenamento de sessões indisponível.' });
        return null;
    }
    if (session.status !== 'authenticated') {
        res.status(401).json({ success: false, error: 'Sessão de avaliador inválida ou expirada. Entre novamente.' });
        return null;
    }
    if (!canDeleteInscricoes(session.evaluator)) {
        res.status(403).json({ success: false, error: 'Sem permissão para gerenciar critérios.' });
        return null;
    }
    if (!redis) {
        res.status(503).json({ success: false, error: 'Armazenamento indisponível.' });
        return null;
    }
    return session.evaluator;
}

app.get('/api/criteria/custom', async (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    try {
        const raw = redis ? await redis.get(RUBRICA_CUSTOM_KEY) : null;
        res.json(normalizarCriteriosCustomizados(raw));
    } catch (e) {
        res.json([]);
    }
});

app.post('/api/criteria/custom', async (req, res) => {
    const evaluator = await requireAuthorizedCriterionEditor(req, res);
    if (!evaluator) return;

    const title = typeof req.body?.title === 'string' && req.body.title.trim()
        ? req.body.title.trim().slice(0, 500)
        : 'Novo critério';
    const texto = typeof req.body?.texto === 'string' ? req.body.texto.trim().slice(0, 2000) : '';
    const blocos = normalizarBlocosCriterio(req.body?.blocos ?? req.body?.bloco);
    try {
        const atuais = normalizarCriteriosCustomizados(await redis.get(RUBRICA_CUSTOM_KEY));
        const key = `${RUBRICA_CUSTOM_PREFIX}${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const novo = { key, title, texto, bloco: blocos[0] || '', blocos };
        const atualizados = [...atuais, novo];
        await redis.set(RUBRICA_CUSTOM_KEY, atualizados);
        console.info(`[Avaliações] Critério customizado ${key} criado por ${evaluator.email}.`);
        return res.json({ success: true, criterion: novo, criteria: atualizados });
    } catch (e) {
        console.error('❌ Erro ao criar critério customizado:', e.message);
        return res.status(500).json({ success: false, error: 'Não foi possível criar o critério.' });
    }
});

app.patch('/api/criteria/custom', async (req, res) => {
    const evaluator = await requireAuthorizedCriterionEditor(req, res);
    if (!evaluator) return;

    const key = String(req.body?.key || '').trim();
    const title = typeof req.body?.title === 'string' ? req.body.title.trim().slice(0, 500) : '';
    const texto = typeof req.body?.texto === 'string' ? req.body.texto.trim().slice(0, 2000) : undefined;
    const blocos = req.body?.blocos !== undefined || req.body?.bloco !== undefined
        ? normalizarBlocosCriterio(req.body?.blocos ?? req.body?.bloco)
        : undefined;
    if (!key.startsWith(RUBRICA_CUSTOM_PREFIX)) {
        return res.status(400).json({ success: false, error: 'Critério inválido.' });
    }
    if (!title) {
        return res.status(400).json({ success: false, error: 'O título do critério não pode ficar vazio.' });
    }
    try {
        const atuais = normalizarCriteriosCustomizados(await redis.get(RUBRICA_CUSTOM_KEY));
        const idx = atuais.findIndex(c => c.key === key);
        if (idx < 0) {
            return res.status(404).json({ success: false, error: 'Critério não encontrado.' });
        }
        const atualizados = atuais.map((c, i) => (i === idx ? { ...c, title, ...(texto !== undefined ? { texto } : {}), ...(blocos !== undefined ? { bloco: blocos[0] || '', blocos } : {}) } : c));
        await redis.set(RUBRICA_CUSTOM_KEY, atualizados);
        console.info(`[Avaliações] Critério customizado ${key} atualizado por ${evaluator.email}.`);
        return res.json({ success: true, criteria: atualizados });
    } catch (e) {
        console.error('❌ Erro ao atualizar critério customizado:', e.message);
        return res.status(500).json({ success: false, error: 'Não foi possível atualizar o critério.' });
    }
});

app.delete('/api/criteria/custom', async (req, res) => {
    const evaluator = await requireAuthorizedCriterionEditor(req, res);
    if (!evaluator) return;

    const key = String(req.query?.key || req.body?.key || '').trim();
    if (!key.startsWith(RUBRICA_CUSTOM_PREFIX)) {
        return res.status(400).json({ success: false, error: 'Critério inválido.' });
    }
    try {
        const atuais = normalizarCriteriosCustomizados(await redis.get(RUBRICA_CUSTOM_KEY));
        const atualizados = atuais.filter(c => c.key !== key);
        await redis.set(RUBRICA_CUSTOM_KEY, atualizados);
        console.info(`[Avaliações] Critério customizado ${key} removido por ${evaluator.email}.`);
        return res.json({ success: true, criteria: atualizados });
    } catch (e) {
        console.error('❌ Erro ao remover critério customizado:', e.message);
        return res.status(500).json({ success: false, error: 'Não foi possível remover o critério.' });
    }
});

const RUBRICA_REMOVIDOS_KEY = 'rubrica_criterios_removidos';

function normalizarCriteriosRemovidos(raw) {
    const parsed = parseRedisValue(raw);
    if (!Array.isArray(parsed)) return [];
    const vistos = new Set();
    const resultado = [];
    for (const item of parsed) {
        const key = String(item || '').trim();
        if (!RUBRICA_NIVEL_CHAVES.includes(key) || vistos.has(key)) continue;
        vistos.add(key);
        resultado.push(key);
    }
    return resultado;
}

app.get('/api/criteria/removed', async (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    try {
        const raw = redis ? await redis.get(RUBRICA_REMOVIDOS_KEY) : null;
        res.json(normalizarCriteriosRemovidos(raw));
    } catch (e) {
        res.json([]);
    }
});

app.delete('/api/criteria/removed', async (req, res) => {
    const evaluator = await requireAuthorizedCriterionEditor(req, res);
    if (!evaluator) return;

    const key = String(req.query?.key || req.body?.key || '').trim();
    if (!RUBRICA_NIVEL_CHAVES.includes(key)) {
        return res.status(400).json({ success: false, error: 'Critério inválido.' });
    }
    try {
        const atuais = normalizarCriteriosRemovidos(await redis.get(RUBRICA_REMOVIDOS_KEY));
        if (atuais.includes(key)) return res.json({ success: true, removed: atuais });
        const atualizados = [...atuais, key];
        await redis.set(RUBRICA_REMOVIDOS_KEY, atualizados);
        console.info(`[Avaliações] Critério padrão ${key} removido por ${evaluator.email}.`);
        return res.json({ success: true, removed: atualizados });
    } catch (e) {
        console.error('❌ Erro ao remover critério padrão:', e.message);
        return res.status(500).json({ success: false, error: 'Não foi possível remover o critério.' });
    }
});

const RUBRICA_ORDEM_KEY = 'rubrica_criterios_ordem';

function normalizarOrdemCriterios(raw, customCriterios = []) {
    const parsed = parseRedisValue(raw);
    const validas = new Set([
        ...RUBRICA_NIVEL_CHAVES,
        ...(Array.isArray(customCriterios) ? customCriterios.map(c => c.key) : [])
    ]);
    if (!Array.isArray(parsed)) return [];
    const vistos = new Set();
    const resultado = [];
    for (const item of parsed) {
        const key = String(item || '').trim();
        if (!key || !validas.has(key) || vistos.has(key)) continue;
        vistos.add(key);
        resultado.push(key);
    }
    return resultado;
}

app.get('/api/criteria/order', async (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    try {
        const custom = redis ? normalizarCriteriosCustomizados(await redis.get(RUBRICA_CUSTOM_KEY)) : [];
        const raw = redis ? await redis.get(RUBRICA_ORDEM_KEY) : null;
        res.json(normalizarOrdemCriterios(raw, custom));
    } catch (e) {
        res.json([]);
    }
});

app.put('/api/criteria/order', async (req, res) => {
    const evaluator = await requireAuthorizedCriterionEditor(req, res);
    if (!evaluator) return;

    if (!Array.isArray(req.body?.order)) {
        return res.status(400).json({ success: false, error: 'Ordem de critérios inválida.' });
    }
    try {
        const custom = normalizarCriteriosCustomizados(await redis.get(RUBRICA_CUSTOM_KEY));
        const ordem = normalizarOrdemCriterios(req.body.order, custom);
        await redis.set(RUBRICA_ORDEM_KEY, ordem);
        console.info(`[Avaliações] Ordem dos critérios atualizada por ${evaluator.email}.`);
        return res.json({ success: true, order: ordem });
    } catch (e) {
        console.error('❌ Erro ao salvar ordem dos critérios:', e.message);
        return res.status(500).json({ success: false, error: 'Não foi possível salvar a ordem dos critérios.' });
    }
});

async function requireEvaluatorCancellationSession(req, res) {
    if (!isSameOriginRequest(req)) {
        res.status(403).json({ error: 'Origem da solicitação não autorizada.' });
        return null;
    }
    const session = await findEvaluatorSession(req);
    if (session.status === 'unavailable') {
        res.status(503).json({ error: 'Armazenamento de sessões indisponível.' });
        return null;
    }
    if (session.status !== 'authenticated') {
        res.status(401).json({ error: 'Sessão de avaliador inválida ou expirada. Entre novamente.' });
        return null;
    }
    return session.evaluator;
}

app.get('/api/evaluator/cancelled-inscriptions', async (req, res) => {
    try {
        const evaluator = await requireEvaluatorCancellationSession(req, res);
        if (!evaluator) return;
        const ids = await redis.smembers(EVALUATOR_CANCELLED_INSCRIPTIONS_KEY);
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
        return res.json(Array.isArray(ids) ? ids.map(String) : []);
    } catch (error) {
        console.error('❌ [Avaliador] Falha ao carregar inscrições canceladas:', error.message);
        return res.status(500).json({ error: 'Não foi possível carregar as inscrições canceladas.' });
    }
});

app.post('/api/evaluator/cancelled-inscriptions', async (req, res) => {
    try {
        const evaluator = await requireEvaluatorCancellationSession(req, res);
        if (!evaluator) return;
        const rawIds = req.body?.inscriptionIds;
        if (!Array.isArray(rawIds) || rawIds.length === 0 || rawIds.length > 500
            || rawIds.some(id => (typeof id !== 'string' && !Number.isSafeInteger(id))
                || !String(id).trim() || String(id).trim().length > 500)) {
            return res.status(400).json({ success: false, error: 'Selecione inscrições válidas para cancelar.' });
        }
        const ids = [...new Set(rawIds.map(id => String(id).trim()))];
        const transaction = redis.multi();
        ids.forEach(id => transaction.sadd(EVALUATOR_CANCELLED_INSCRIPTIONS_KEY, id));
        await transaction.exec();
        return res.json({ success: true, cancelledCount: ids.length });
    } catch (error) {
        console.error('❌ [Avaliador] Falha ao cancelar inscrições:', error.message);
        return res.status(500).json({ success: false, error: 'Não foi possível cancelar as inscrições selecionadas.' });
    }
});

// ============================================================
// T003 — SISTEMA DE AVALIAÇÃO: AVALIAÇÕES
// ============================================================

app.post('/api/save-assessment', async (req, res) => {
    const { inscriptionId, evaluatorEmail, scoresJson, finalize, inscriptionSnapshot } = req.body || {};
    if (!inscriptionId || !evaluatorEmail || !scoresJson || typeof scoresJson !== 'object' || Array.isArray(scoresJson)) {
        return res.status(400).json({ error: 'Dados incompletos.' });
    }
    if (!redis) return res.status(503).json({ error: 'Armazenamento de avaliações indisponível.' });
    try {
        const avaliacoes = await assessmentStore.getByInscription(inscriptionId);
        const emailNormalizado = String(evaluatorEmail).trim().toLowerCase();
        // Somente leitura não registra avaliações — nem rascunho, nem final.
        const avaliadoresRaw = redis ? await redis.get('avaliadores') : null;
        const avaliadores = parseRedisValue(avaliadoresRaw) || [];
        const avaliadorAtual = avaliadores.find(
            avaliador => String(avaliador?.email || '').trim().toLowerCase() === emailNormalizado
        );
        if (isReadOnlyEvaluator(avaliadorAtual)) {
            return res.status(403).json({ error: 'Este avaliador está marcado como somente leitura e não pode registrar avaliações.' });
        }
        // Só as N primeiras finalizadas contam: a reprovação de uma avaliação
        // extra não bloqueia as demais avaliações.
        const cfgRaw = redis ? await redis.get('agendamentos_config') : null;
        const cfg = parseRedisValue(cfgRaw) || {};
        const necessarias = resolveRequiredEvaluationCount({
            mode: cfg.avaliacoesNecessariasModo,
            manualCount: cfg.avaliacoesNecessarias,
            evaluatorCount: redis ? contarAvaliadoresComDireitoAVoto(avaliadores) : null
        });
        const desclassificacaoExistente = encontrarDesclassificacaoProposta(
            obterAvaliacoesContadas(avaliacoes, necessarias)
        );
        const idx = avaliacoes.findIndex(a => String(a.evaluatorEmail || '').trim().toLowerCase() === emailNormalizado);
        const scoresAnteriores = idx >= 0 && avaliacoes[idx].scoresJson && typeof avaliacoes[idx].scoresJson === 'object'
            ? avaliacoes[idx].scoresJson
            : {};
        const podeCorrigirReprovacao = podeCorrigirDesclassificacao(
            obterAvaliacoesContadas(avaliacoes, necessarias),
            emailNormalizado,
            scoresJson,
            finalize
        );
        if (desclassificacaoExistente && podeCorrigirReprovacao) {
            if (!isSameOriginRequest(req)) {
                return res.status(403).json({ error: 'Origem da solicitação não autorizada.' });
            }
            const session = await findEvaluatorSession(req);
            if (session.status === 'unavailable') {
                return res.status(503).json({ error: 'Armazenamento de sessões indisponível.' });
            }
            if (session.status !== 'authenticated') {
                return res.status(401).json({ error: 'Sessão de avaliador inválida. Entre novamente.' });
            }
            if (String(session.evaluator?.email || '').trim().toLowerCase() !== emailNormalizado) {
                return res.status(403).json({ error: 'Somente o avaliador responsável pode corrigir a reprovação.' });
            }
        }
        if (desclassificacaoExistente && !podeCorrigirReprovacao) {
            return res.status(409).json({
                error: `Inscrição reprovada automaticamente pelo item ${desclassificacaoExistente.item}. As demais avaliações foram encerradas.`,
                disqualification: desclassificacaoExistente
            });
        }
        const scoresAtualizados = { ...scoresAnteriores, ...scoresJson };
        const criteriosRaw = await redis.get('criterios');
        const criteriosAtivos = parseRedisValue(criteriosRaw) || CRITERIOS_DEFAULT;
        const rubricaNiveis = ehRubricaDeNiveis(criteriosAtivos);
        const desclassificacao = rubricaNiveis
            ? encontrarCriterioEliminatorioReprovado(scoresAtualizados)
            : null;
        const customCriterios = rubricaNiveis
            ? normalizarCriteriosCustomizados(await redis.get(RUBRICA_CUSTOM_KEY))
            : [];
        // Critério padrão excluído na aba Critérios (ex.: 8.1.8, substituído
        // por um critério novo) não aparece na avaliação, então também não
        // pode ser exigido na finalização — senão o salvamento geral sempre
        // falha pedindo um critério que o avaliador nunca vê.
        const criteriosRemovidos = rubricaNiveis
            ? normalizarCriteriosRemovidos(await redis.get(RUBRICA_REMOVIDOS_KEY))
            : [];
        const chavesAvaliacao = rubricaNiveis
            ? [...RUBRICA_NIVEL_CHAVES, ...customCriterios.map(c => c.key)]
                .filter(chave => !criteriosRemovidos.includes(chave))
            : criteriosAtivos.map(criterio => criterio.id);
        if (finalize === true && !desclassificacao) {
            const niveisValidos = criteriosAtivos.map(criterio => Number(criterio.peso));
            // Valida o conjunto completo (notas já salvas em cascata + as
            // deste salvamento), não só o que veio nesta requisição.
            const incompletos = chavesAvaliacao.filter(chave => {
                const valor = scoresAtualizados[chave];
                if (valor === undefined || valor === null || String(valor).trim() === '') return true;
                const nota = Number(valor);
                if (!Number.isFinite(nota)) return true;
                return rubricaNiveis
                    ? !niveisValidos.includes(nota)
                    : nota < 1 || nota > 10;
            });
            if (chavesAvaliacao.length === 0 || incompletos.length > 0) {
                return res.status(400).json({ error: 'O salvamento geral precisa incluir todos os critérios antes de finalizar a avaliação.' });
            }
        }
        const updatedAt = new Date().toISOString();
        const corrigiuReprovacaoPropria = Boolean(
            encontrarCriterioEliminatorioReprovado(scoresAnteriores)
            && !encontrarCriterioEliminatorioReprovado(scoresAtualizados)
        );
        // Salvar um critério mantém a avaliação em andamento; só o salvamento
        // geral explícito pode concluí-la, mesmo quando ela já foi finalizada.
        const finalized = finalize === true || Boolean(desclassificacao);
        const entry = {
            ...(idx >= 0 ? avaliacoes[idx] : {}),
            inscriptionId,
            evaluatorEmail: emailNormalizado,
            scoresJson: scoresAtualizados,
            finalized,
            finalizedAt: finalized ? updatedAt : null,
            updatedAt,
            inscriptionSnapshot: normalizarSnapshotAvaliacao(inscriptionSnapshot)
                || (idx >= 0 ? avaliacoes[idx].inscriptionSnapshot : null),
            ...(desclassificacao ? { classification: 'Reprovada' } : {})
        };
        if (corrigiuReprovacaoPropria && entry.classification === 'Reprovada') {
            delete entry.classification;
        }
        await assessmentStore.save(entry);
        const savedAssessments = await assessmentStore.getByInscription(inscriptionId);
        const savedEntry = savedAssessments.find(
            av => String(av.evaluatorEmail || '').trim().toLowerCase() === emailNormalizado
        );
        const desclassificacaoDaProposta = encontrarDesclassificacaoProposta(
            obterAvaliacoesContadas(savedAssessments, necessarias)
        );
        const scoresConfirmed = savedEntry && Object.entries(scoresAtualizados).every(
            ([criterion, score]) => savedEntry.scoresJson?.[criterion] === score
        );
        if (!savedEntry || !scoresConfirmed || savedEntry.finalized !== entry.finalized) {
            return res.status(500).json({ error: 'Não foi possível confirmar a persistência da avaliação.' });
        }
        res.json({
            success: true,
            finalized: savedEntry.finalized,
            finalizedAt: savedEntry.finalizedAt || null,
            disqualification: desclassificacao,
            proposalDisqualification: desclassificacaoDaProposta
        });
    } catch (e) {
        res.status(500).json({ error: 'Erro ao salvar avaliação.' });
    }
});

app.post('/api/save-assessment-classification', async (req, res) => {
    const { inscriptionId, evaluatorEmail } = req.body || {};
    const classification = typeof req.body?.classification === 'string'
        ? req.body.classification.trim()
        : null;
    if (!inscriptionId || !evaluatorEmail || classification === null) {
        return res.status(400).json({ error: 'Dados incompletos.' });
    }
    if (classification.length > 100) {
        return res.status(400).json({ error: 'A classificação deve ter no máximo 100 caracteres.' });
    }
    if (!redis) return res.status(503).json({ error: 'Armazenamento de avaliações indisponível.' });
    try {
        const avaliacoes = await assessmentStore.getByInscription(inscriptionId);
        const avaliadoresRaw = redis ? await redis.get('avaliadores') : null;
        const avaliadores = parseRedisValue(avaliadoresRaw) || [];
        const cfgRaw = redis ? await redis.get('agendamentos_config') : null;
        const cfg = parseRedisValue(cfgRaw) || {};
        const necessarias = resolveRequiredEvaluationCount({
            mode: cfg.avaliacoesNecessariasModo,
            manualCount: cfg.avaliacoesNecessarias,
            evaluatorCount: redis ? contarAvaliadoresComDireitoAVoto(avaliadores) : null
        });
        const desclassificacao = encontrarDesclassificacaoProposta(
            obterAvaliacoesContadas(avaliacoes, necessarias)
        );
        if (desclassificacao) {
            return res.status(409).json({
                error: `A inscrição foi reprovada automaticamente pelo item ${desclassificacao.item}.`,
                disqualification: desclassificacao
            });
        }
        const emailNormalizado = String(evaluatorEmail).trim().toLowerCase();
        const idx = avaliacoes.findIndex(a => String(a.evaluatorEmail || '').trim().toLowerCase() === emailNormalizado);
        if (idx < 0) return res.status(404).json({ error: 'Avaliação do avaliador não encontrada.' });

        const avaliacaoAtualizada = {
            ...avaliacoes[idx],
            classification,
            updatedAt: new Date().toISOString()
        };
        await assessmentStore.save(avaliacaoAtualizada);
        const savedAssessments = await assessmentStore.getByInscription(inscriptionId);
        const savedEntry = savedAssessments.find(
            a => String(a.evaluatorEmail || '').trim().toLowerCase() === emailNormalizado
        );
        if (!savedEntry || savedEntry.classification !== classification) {
            return res.status(500).json({ error: 'Não foi possível confirmar a persistência da classificação.' });
        }
        res.json({ success: true, classification: savedEntry.classification });
    } catch (e) {
        res.status(500).json({ error: 'Erro ao salvar a classificação.' });
    }
});

app.get('/api/admin/relatorio-avaliacoes', async (req, res) => {
    try {
        const inscricoes = await getAgendamentos();
        const criteriosRaw = redis ? await redis.get('criterios') : null;
        const criterios = parseRedisValue(criteriosRaw) || [
            { id: 'A', nome: 'Qualidade Artística', peso: 1 },
            { id: 'B', nome: 'Relevância Cultural', peso: 1 },
            { id: 'C', nome: 'Acessibilidade', peso: 1 },
            { id: 'D', nome: 'Viabilidade Técnica', peso: 1 }
        ];
        const cfgRaw = redis ? await redis.get('agendamentos_config') : null;
        const cfg = parseRedisValue(cfgRaw) || {};
        const avaliadoresRaw = redis ? await redis.get('avaliadores') : null;
        const avaliadoresCadastrados = parseRedisValue(avaliadoresRaw);
        const necessarias = resolveRequiredEvaluationCount({
            mode: cfg.avaliacoesNecessariasModo,
            manualCount: cfg.avaliacoesNecessarias,
            evaluatorCount: redis
                ? contarAvaliadoresComDireitoAVoto(avaliadoresCadastrados)
                : null
        });
        const rubricaNiveis = ehRubricaDeNiveis(criterios);
        const criteriosRelatorio = rubricaNiveis
            ? [{ id: RUBRICA_NIVEL_ID, nome: 'Pontuação da avaliação', peso: 1 }]
            : criterios;
        const pesoTotal = criteriosRelatorio.reduce((s, c) => {
            const peso = Number(c.peso);
            return s + (Number.isFinite(peso) ? peso : 1);
        }, 0) || 1;

        const linhas = [];
        for (const p of inscricoes) {
            const id = p.id || p.email;
            if (!id) continue;
            const avaliacoesSalvas = assessmentStore
                ? await assessmentStore.getByInscription(id)
                : [];
            // Só as N primeiras finalizadas contam para a média e o status.
            const avaliacoes = obterAvaliacoesContadas(avaliacoesSalvas, necessarias);

            const detalhesPorCriterio = {};
            criteriosRelatorio.forEach(c => {
                const peso = Number(c.peso);
                detalhesPorCriterio[c.id] = {
                    nome: c.nome,
                    peso: Number.isFinite(peso) ? peso : 1,
                    soma: 0,
                    n: 0
                };
            });

            let totalPontos = 0;
            avaliacoes.forEach(av => {
                const sc = av.scoresJson || {};
                criteriosRelatorio.forEach(c => {
                    const nota = parseFloat(sc[c.id] ?? 0);
                    totalPontos += nota * c.peso;
                    if (rubricaNiveis ? Object.prototype.hasOwnProperty.call(sc, c.id) : nota > 0) {
                        detalhesPorCriterio[c.id].soma += nota;
                        detalhesPorCriterio[c.id].n += 1;
                    }
                });
            });

            const mediaFinal = avaliacoes.length > 0
                ? +(totalPontos / avaliacoes.length / pesoTotal).toFixed(2)
                : null;

            const mediasPorCriterio = {};
            Object.entries(detalhesPorCriterio).forEach(([cid, d]) => {
                mediasPorCriterio[cid] = {
                    nome: d.nome,
                    peso: d.peso,
                    media: d.n > 0 ? +(d.soma / d.n).toFixed(2) : null
                };
            });

            const avaliadoresList = avaliacoes.map(a => a.evaluatorEmail).filter(Boolean);
            const statusAvaliacao = avaliacoes.length === 0
                ? 'Sem avaliações'
                : (avaliacoes.length >= necessarias ? 'Concluída' : 'Em andamento');

            linhas.push({
                id,
                evento: p.evento || '',
                proponente: p.nome || '',
                email: p.email || '',
                local: p.localNome || p.local || '',
                qtdAvaliacoes: avaliacoes.length,
                necessarias,
                statusAvaliacao,
                mediaFinal,
                mediasPorCriterio,
                avaliadores: avaliadoresList
            });
        }

        linhas.sort((a, b) => {
            if (a.mediaFinal === null && b.mediaFinal === null) return 0;
            if (a.mediaFinal === null) return 1;
            if (b.mediaFinal === null) return -1;
            return b.mediaFinal - a.mediaFinal;
        });

        res.json({
            criterios: criteriosRelatorio.map(c => {
                const peso = Number(c.peso);
                return { id: c.id, nome: c.nome, peso: Number.isFinite(peso) ? peso : 1 };
            }),
            necessarias,
            total: linhas.length,
            avaliadas: linhas.filter(l => l.qtdAvaliacoes > 0).length,
            ranking: linhas
        });
    } catch (e) {
        console.error('[/api/admin/relatorio-avaliacoes] erro:', e);
        res.status(500).json({ error: 'Erro ao gerar relatório de avaliações.' });
    }
});

app.get('/api/my-assessments', async (req, res) => {
    const evaluatorEmail = String(req.query?.evaluatorEmail || '').trim().toLowerCase();
    if (!evaluatorEmail) return res.status(400).json({ error: 'E-mail do avaliador obrigatório.' });
    if (!assessmentStore) return res.status(503).json({ error: 'Armazenamento de avaliações indisponível.' });
    try {
        const inscricoes = await getAgendamentos();
        const inscricoesPorId = new Map();
        for (const inscricao of inscricoes) {
            const id = String(inscricao?.id || inscricao?.email || '').trim();
            if (!id) continue;
            inscricoesPorId.set(id, inscricao);
        }
        const avaliacoes = await assessmentStore.getByEvaluator(evaluatorEmail);
        res.json(avaliacoes.map(avaliacao => {
            const inscricao = inscricoesPorId.get(String(avaliacao.inscriptionId));
            return {
                ...avaliacao,
                inscriptionSnapshot: normalizarSnapshotAvaliacao(avaliacao.inscriptionSnapshot)
                    || normalizarSnapshotAvaliacao(inscricao)
                    || null
            };
        }));
    } catch (e) {
        res.status(500).json({ error: 'Erro ao buscar as avaliações do avaliador.' });
    }
});

app.get('/api/finalized-assessments', async (req, res) => {
    if (!assessmentStore) return res.status(503).json({ error: 'Armazenamento de avaliações indisponível.' });
    try {
        const avaliacoes = await assessmentStore.getAllFinalized();
        res.json(avaliacoes.map(avaliacao => ({
            ...avaliacao,
            inscriptionSnapshot: normalizarSnapshotAvaliacao(avaliacao.inscriptionSnapshot) || null
        })));
    } catch (e) {
        res.status(500).json({ error: 'Erro ao buscar as avaliações finalizadas.' });
    }
});

app.get('/api/assessments/:inscriptionId', async (req, res) => {
    const { inscriptionId } = req.params;
    try {
        const avaliacoes = assessmentStore
            ? await assessmentStore.getByInscription(inscriptionId)
            : [];
        res.json(avaliacoes);
    } catch (e) {
        res.status(500).json({ error: 'Erro ao buscar avaliações.' });
    }
});

// ============================================================
// T004a — EDIÇÃO DE ETAPAS (via painel admin)
// ============================================================

const NOMES_ETAPAS_CALENDARIO = {
    ensaio: 'Ensaio',
    montagem: 'Montagem',
    evento: 'Evento',
    desmontagem: 'Desmontagem'
};

const normalizarTextoCalendario = (valor) => String(valor || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

const etapasParaCalendario = (etapas) => Object.entries(etapas || {}).flatMap(([tipo, valor]) => {
    const itens = Array.isArray(valor) ? valor : [valor];
    return itens.map((item, index) => {
        if (!item || !item.data) return null;
        const total = itens.length;
        const nome = NOMES_ETAPAS_CALENDARIO[tipo] || tipo;
        return {
            tipo,
            index,
            data: item.data,
            horario: item.horario || '',
            titulo: `${total > 1 ? `${nome} ${index + 1}` : nome}`,
        };
    }).filter(Boolean);
});

const etapaDoTituloCalendario = (summary) => {
    const prefixo = String(summary || '').split(':')[0].trim();
    const prefixoNormalizado = normalizarTextoCalendario(prefixo);
    for (const [tipo, nome] of Object.entries(NOMES_ETAPAS_CALENDARIO)) {
        const nomeNormalizado = normalizarTextoCalendario(nome);
        if (prefixoNormalizado === nomeNormalizado) return { tipo, index: 0 };
        const numerada = prefixoNormalizado.match(new RegExp(`^${nomeNormalizado}\\s+(\\d+)$`));
        if (numerada) return { tipo, index: Number(numerada[1]) - 1 };
    }
    return null;
};

async function listarEventosCalendario(calendarId, privateExtendedProperty) {
    if (!googleAuthClient) await initGoogleAuth();
    if (!googleAuthClient) throw new Error('Autenticação do Google Calendar indisponível.');

    const eventos = [];
    let pageToken;
    do {
        const resposta = await calendar.events.list({
            auth: googleAuthClient,
            calendarId,
            maxResults: 2500,
            singleEvents: true,
            ...(privateExtendedProperty ? { privateExtendedProperty } : {}),
            ...(pageToken ? { pageToken } : {})
        });
        eventos.push(...(resposta.data.items || []));
        pageToken = resposta.data.nextPageToken;
    } while (pageToken);
    return eventos.filter(evento => evento && evento.id);
}

const calendarContactNoteService = createCalendarContactNoteService({
    getAuth: () => googleAuthClient,
    calendar,
    drive,
    docs,
    folderId: GOOGLE_NOTAS_FOLDER_ID,
    noteWebhookUrl: GOOGLE_NOTAS_WEBHOOK_URL,
    noteWebhookSecret: GOOGLE_NOTAS_WEBHOOK_SECRET,
    getAllowedReaderEmails: async () => {
        const emails = [
            process.env.ADMIN_EMAIL,
            process.env.DAC_EMAIL,
            process.env.SENDER_EMAIL
        ];
        if (redis) {
            try {
                const avaliadores = parseRedisValue(await redis.get('avaliadores')) || [];
                if (Array.isArray(avaliadores)) {
                    avaliadores.forEach(av => {
                        if (av?.email) emails.push(av.email);
                    });
                }
            } catch {}
        }
        return emails;
    },
    listRegistrationEvents: async agendamento => {
        const id = String(agendamento?.id || '').trim();
        if (!id) return [];
        const primaryCalendarId = agendamento?.calendarId
            || CALENDAR_IDS[(agendamento?.local || 'teatro').toLowerCase()]
            || CALENDAR_IDS.teatro;
        const calendarIds = [...new Set([primaryCalendarId, ...Object.values(CALENDAR_IDS)].filter(Boolean))];

        const encontrados = [];
        for (const calendarId of calendarIds) {
            const eventos = await listarEventosCalendario(calendarId, [
                'dac_source=sistema',
                `dac_inscricao_id=${id}`
            ]);
            if (eventos.length) {
                encontrados.push(...eventos.map(evento => ({ ...evento, calendarId })));
            }
        }
        if (encontrados.length) return encontrados;

        const etapasEvento = Array.isArray(agendamento?.etapas?.evento)
            ? agendamento.etapas.evento
            : agendamento?.etapas?.evento
                ? [agendamento.etapas.evento]
                : [];
        const eventIds = [...new Set(etapasEvento.map(e => String(e?.calendarEventId || '').trim()).filter(Boolean))];
        for (const eventId of eventIds) {
            for (const calendarId of calendarIds) {
                try {
                    const resp = await calendar.events.get({ auth: googleAuthClient, calendarId, eventId });
                    if (resp?.data?.id && resp.data.status !== 'cancelled') {
                        encontrados.push({ ...resp.data, calendarId });
                        break;
                    }
                } catch {}
            }
        }
        return encontrados;
    },
    saveNoteReference: async (id, calendarContactNote) => (
        updateAgendamento(id, { calendarContactNote })
    )
});

const sincronizarNotaContatoCalendario = async (agendamento, { includeDiagnostics = false } = {}) => {
    if (!googleAuthClient) await initGoogleAuth();
    const resultado = await calendarContactNoteService.sync(agendamento);
    if (resultado.status === 'attached' || resultado.status === 'attached_metadata_not_saved') {
        console.log(`✅ [Calendar] Nota de contato sincronizada: ${resultado.status}; anexos adicionados ${resultado.attached || 0}.`);
    } else if (!['not_applicable', 'not_configured'].includes(resultado.status)) {
        console.warn(`⚠️ [Calendar] Nota de contato não sincronizada: status=${resultado.status}; etapa=${resultado.failedStep || 'validação'}; código=${resultado.errorCode || 'indisponível'}.`);
    }
    return {
        status: resultado.status,
        attached: resultado.attached || 0,
        eventCount: resultado.eventCount || 0,
        ...(includeDiagnostics ? {
            failedStep: resultado.failedStep || null,
            errorCode: resultado.errorCode || null,
            errorReason: resultado.errorReason || null
        } : {})
    };
};

async function sincronizarEtapasNoGoogleCalendar(agendamentoAnterior, etapasNovas) {
    const resultado = {
        status: 'updated',
        updated: 0,
        created: 0,
        deleted: 0,
        matched: 0,
        errors: []
    };
    const id = String(agendamentoAnterior?.id || '').trim();
    if (!id) {
        return { ...resultado, status: 'error', errors: ['Inscrição sem identificador.'] };
    }

    const calendarId = agendamentoAnterior.calendarId
        || CALENDAR_IDS[(agendamentoAnterior.local || 'teatro').toLowerCase()]
        || CALENDAR_IDS.teatro;
    const etapasAntigas = etapasParaCalendario(agendamentoAnterior.etapas);
    const etapasAtualizadas = etapasParaCalendario(etapasNovas);
    const isLegada = agendamentoAnterior.isLegada === true || id.startsWith('forms_');

    try {
        // Inscrições unificadas já recebem este identificador privado ao criar
        // cada evento. Isso evita depender do título ou da descrição do evento.
        let eventos = await listarEventosCalendario(calendarId, [
            'dac_source=sistema',
            `dac_inscricao_id=${id}`
        ]);

        // Eventos antigos não têm o identificador privado. Para eles, usar
        // somente títulos que correspondam à inscrição é mais seguro que criar
        // eventos duplicados no Calendar.
        if (eventos.length === 0) {
            const todosEventos = await listarEventosCalendario(calendarId);
            const titulosAntigos = new Set([
                ...etapasAntigas.map(etapa => `${etapa.titulo}: ${agendamentoAnterior.evento}`),
                ...(agendamentoAnterior.calendarDates || []).map(item => item.resumo).filter(Boolean)
            ]);
            const nomeEvento = normalizarTextoCalendario(agendamentoAnterior.evento);
            const email = normalizarTextoCalendario(agendamentoAnterior.email);
            eventos = todosEventos.filter(evento => {
                const titulo = String(evento.summary || '');
                const tituloNormalizado = normalizarTextoCalendario(titulo);
                const tituloConhecido = titulosAntigos.has(titulo);
                const temNomeEvento = nomeEvento && tituloNormalizado.includes(nomeEvento);
                const temEmail = email && normalizarTextoCalendario(evento.description).includes(email);
                return (tituloConhecido && (temNomeEvento || temEmail)) || (temNomeEvento && temEmail);
            });
        }

        // Uma inscrição unificada sem eventos pode ser reparada ao salvar.
        // Para inscrições legadas, não criamos eventos sem uma correspondência
        // segura, pois isso poderia duplicar eventos históricos.
        if (eventos.length === 0 && isLegada) {
            return {
                ...resultado,
                status: etapasAtualizadas.length === 0 ? 'updated' : 'no-events',
                errors: etapasAtualizadas.length > 0
                    ? ['Nenhum evento correspondente foi encontrado no Google Calendar.']
                    : []
            };
        }

        const usados = new Set();
        const pares = [];
        const buscarEvento = (etapa, preferirTitulo = false) => eventos.find((evento, indice) => {
            if (usados.has(indice)) return false;
            const tituloEsperado = `${etapa.titulo}: ${agendamentoAnterior.evento}`;
            if (preferirTitulo && evento.summary !== tituloEsperado) return false;
            if (!preferirTitulo) {
                const etapaDoEvento = etapaDoTituloCalendario(evento.summary);
                if (!etapaDoEvento || etapaDoEvento.tipo !== etapa.tipo || etapaDoEvento.index !== etapa.index) return false;
            }
            usados.add(indice);
            return true;
        });

        // Primeiro preserva eventos que ainda representam o mesmo tipo/posição.
        for (const etapa of etapasAtualizadas) {
            const evento = buscarEvento(etapa) || buscarEvento(etapa, true);
            if (evento) pares.push({ etapa, evento });
        }

        // Se o administrador trocou o tipo da etapa, reutiliza os eventos
        // restantes pela ordem, em vez de criar um duplicado.
        const etapasSemEvento = etapasAtualizadas.filter(etapa =>
            !pares.some(par => par.etapa === etapa)
        );
        const eventosRestantes = eventos.filter((_, indice) => !usados.has(indice));
        etapasSemEvento.forEach((etapa, indice) => {
            const evento = eventosRestantes[indice];
            if (!evento) return;
            const eventoIndex = eventos.indexOf(evento);
            usados.add(eventoIndex);
            pares.push({ etapa, evento });
        });

        for (const par of pares) {
            const { etapa, evento } = par;
            resultado.matched++;
            if (!etapa.horario) {
                resultado.errors.push(`A etapa "${etapa.titulo}" não possui horário completo.`);
                continue;
            }
            const [startTime, endTime] = String(etapa.horario).split(' às ');
            if (!startTime || !endTime) {
                resultado.errors.push(`Horário inválido na etapa "${etapa.titulo}".`);
                continue;
            }
            try {
                await calendar.events.patch({
                    auth: googleAuthClient,
                    calendarId,
                    eventId: evento.id,
                    resource: {
                        summary: `${etapa.titulo}: ${agendamentoAnterior.evento}`,
                        start: {
                            dateTime: `${etapa.data}T${startTime}:00-03:00`,
                            timeZone: 'America/Sao_Paulo'
                        },
                        end: {
                            dateTime: `${etapa.data}T${endTime}:00-03:00`,
                            timeZone: 'America/Sao_Paulo'
                        }
                    }
                });
                resultado.updated++;
            } catch (erro) {
                resultado.errors.push(`Falha ao atualizar "${etapa.titulo}": ${erro.message}`);
            }
        }

        for (const etapa of etapasAtualizadas) {
            if (pares.some(par => par.etapa === etapa)) continue;
            if (!etapa.horario) {
                resultado.errors.push(`A etapa "${etapa.titulo}" não possui horário completo.`);
                continue;
            }
            const eventoCriado = await createCalendarEvent(
                `${etapa.titulo}: ${agendamentoAnterior.evento}`,
                '<strong>EM ANÁLISE</strong>',
                etapa.data,
                etapa.horario,
                calendarId,
                id
            );
            if (eventoCriado) resultado.created++;
            else resultado.errors.push(`Falha ao criar "${etapa.titulo}" no Google Calendar.`);
        }

        for (const [indice, evento] of eventos.entries()) {
            if (usados.has(indice)) continue;
            try {
                await calendar.events.delete({ auth: googleAuthClient, calendarId, eventId: evento.id });
                resultado.deleted++;
            } catch (erro) {
                resultado.errors.push(`Falha ao excluir o evento "${evento.summary || evento.id}": ${erro.message}`);
            }
        }

        if (resultado.errors.length > 0) resultado.status = 'partial';
        if (eventos.length === 0 && etapasAtualizadas.length === 0) resultado.status = 'updated';
        return resultado;
    } catch (erro) {
        console.error('❌ [Calendar] Erro geral ao sincronizar etapas:', erro.message);
        return { ...resultado, status: 'error', errors: [erro.message] };
    }
}

// ---- Helpers para etapas de inscrições legadas (Forms-only) ----
async function getLegadasEtapas() {
    try {
        const raw = await redis.get('agendamentos_legadas_etapas');
        return parseRedisValue(raw) || {};
    } catch { return {}; }
}
async function setLegadaEtapas(id, etapas) {
    const map = await getLegadasEtapas();
    map[id] = etapas;
    await redis.set('agendamentos_legadas_etapas', JSON.stringify(map));
}

const TERMOS_LEGADAS_KEY = 'termos_assinados_legadas';
async function getTermosLegadas() {
    try {
        if (!redis) return {};
        const raw = await redis.get(TERMOS_LEGADAS_KEY);
        return parseRedisValue(raw) || {};
    } catch { return {}; }
}
async function saveTermoLegada(id, dados) {
    try {
        if (!redis) return false;
        const map = await getTermosLegadas();
        map[id] = dados;
        await redis.set(TERMOS_LEGADAS_KEY, JSON.stringify(map));
        return true;
    } catch (e) {
        console.error('❌ [Redis] Erro ao salvar termo legado:', e.message);
        return false;
    }
}

async function salvarReferenciaPdfTermo(id, referencia) {
    const idNormalizado = String(id || '');
    if (!idNormalizado || !referencia) return false;
    if (idNormalizado.startsWith('forms_')) {
        const mapa = await getTermosLegadas();
        const atual = mapa[idNormalizado] || {};
        return saveTermoLegada(idNormalizado, { ...atual, termoPdf: referencia });
    }
    return updateAgendamento(idNormalizado, { termoPdf: referencia });
}

app.post('/api/admin/atualizar-termo', async (req, res) => {
    const { id, termoDados, marcarConcluido = true } = req.body || {};
    if (!id || !termoDados || typeof termoDados !== 'object' || Array.isArray(termoDados)) {
        return res.status(400).json({ error: 'ID e dados do termo são obrigatórios.' });
    }

    const camposPermitidos = [
        'espacoTeatro', 'espacoIgreja', 'nomeEvento', 'dataHorarioEvento',
        'outrasInformacoes', 'nomeCompleto', 'cpfCnpj', 'rg', 'telefone',
        'email', 'endereco', 'numero', 'apartamento', 'bairro', 'cidade'
    ];
    const dadosLimpos = {};
    camposPermitidos.forEach(campo => {
        const valor = termoDados[campo];
        if (typeof valor === 'boolean' || typeof valor === 'string') {
            dadosLimpos[campo] = typeof valor === 'string' ? valor.trim() : valor;
        }
    });

    try {
        if (String(id).startsWith('forms_')) {
            const termos = await getTermosLegadas();
            const anterior = termos[String(id)] || {};
            const success = await saveTermoLegada(String(id), {
                ...anterior,
                termoAssinado: marcarConcluido === true,
                termoDados: dadosLimpos
            });
            if (!success) return res.status(500).json({ error: 'Não foi possível salvar o termo legado.' });
            return res.json({ success: true, termoAssinado: marcarConcluido === true });
        }

        const agendamentos = await getAgendamentos();
        const agendamento = agendamentos.find(item => String(item.id) === String(id));
        if (!agendamento) return res.status(404).json({ error: 'Inscrição não encontrada.' });

        const success = await updateAgendamento(id, {
            termoAssinado: marcarConcluido === true,
            termoDados: dadosLimpos
        });
        if (!success) return res.status(500).json({ error: 'Não foi possível salvar o termo.' });

        let calendarDescriptionUpdated = null;
        let calendarContactNote = null;
        if (marcarConcluido === true) {
            const agendamentoAtualizado = (await getAgendamentos())
                .find(item => String(item.id) === String(id));
            if (agendamentoAtualizado) {
                if (agendamentoAtualizado.inscricaoTeste === true) {
                    calendarDescriptionUpdated = await atualizarCalendarioComSinopseInscricao(agendamentoAtualizado);
                }
                calendarContactNote = await sincronizarNotaContatoCalendario(agendamentoAtualizado, {
                    includeDiagnostics: true
                });
            }
        }

        return res.json({
            success: true,
            termoAssinado: marcarConcluido === true,
            calendarDescriptionUpdated,
            calendarContactNote
        });
    } catch (e) {
        console.error('❌ [/api/admin/atualizar-termo] erro:', e.message);
        return res.status(500).json({ error: 'Erro interno ao salvar o termo.' });
    }
});

app.post('/api/admin/atualizar-etapas', async (req, res) => {
    const { id, ...campos } = req.body;
    if (!id || Object.keys(campos).length === 0) {
        return res.status(400).json({ error: 'ID e campos para atualizar são obrigatórios.' });
    }

    // Buscar o agendamento atual antes de atualizar (para ter email, evento,
    // calendarId e os identificadores privados dos eventos do Calendar).
    const agendamentos = await getAgendamentos();
    const ag = agendamentos.find(a => a.id === id);
    const isLegada = String(id).startsWith('forms_');
    if (!ag && !isLegada) return res.status(404).json({ error: 'Agendamento não encontrado.' });
    if (campos.etapas !== undefined) {
        const erroRegraCronograma = validateScheduleRules(campos.etapas);
        if (erroRegraCronograma) return res.status(400).json({ error: erroRegraCronograma });
    }

    // Inscrições legadas (Forms-only) têm IDs "forms_..." e as etapas ficam
    // numa chave separada, mas agora também passam pela sincronização segura
    // quando o evento correspondente é localizado.
    const success = isLegada
        ? (campos.etapas !== undefined ? await setLegadaEtapas(id, campos.etapas) !== false : true)
        : await updateAgendamento(id, campos);
    if (!success) return res.status(500).json({ error: 'Erro ao salvar no banco de dados.' });

    let calendarSync = null;
    if (campos.etapas !== undefined && ag) {
        calendarSync = await sincronizarEtapasNoGoogleCalendar(ag, campos.etapas);
    }

    return res.json({ success: true, calendarSync });
});

// Envio manual e registro da mensagem de divulgação institucional.
app.post('/api/admin/enviar-divulgacao', requireAdminSession, async (req, res) => {
    const { id, mensagem } = req.body || {};
    if (!id) return res.status(400).json({ error: 'ID da inscrição não fornecido.' });
    try {
        const agendamento = await buscarInscricaoPorId(id);
        if (!agendamento) return res.status(404).json({ error: 'Inscrição não encontrada.' });
        if (!termoAutorizacaoCompleto(agendamento)) {
            return res.status(409).json({
                error: 'A divulgação institucional só pode ser enviada depois que o termo de autorização estiver completo.'
            });
        }
        const email = String(agendamento.email || '').trim().toLowerCase();
        if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            return res.status(400).json({ error: 'A inscrição não possui um e-mail válido para envio.' });
        }
        const configs = await getConfigs('envio manual divulgação institucional');
        const mensagemInformada = String(mensagem || '').trim();
        const mensagemFinal = mensagemInformada
            ? obterMensagemDivulgacao({ mensagemDivulgacao: mensagemInformada })
            : obterMensagemDivulgacao(configs);
        const primeiroEvento = obterInicioDoPrimeiroEvento(agendamento);
        const resultado = await enviarDivulgacaoInstitucional(agendamento, mensagemFinal, 'manual');
        if (!resultado) return res.status(502).json({ error: 'Não foi possível enviar o e-mail de divulgação.' });
        if (redis && primeiroEvento) {
            await registrarDivulgacaoInstitucionalEnviada(agendamento, primeiroEvento, {
                status: 'sent', origem: 'manual', email,
                enviadoEm: new Date().toISOString(),
                primeiroEvento: primeiroEvento.inicioDate.toISOString(), mensagem: mensagemFinal
            });
        }
        res.json({ success: true, email, messageId: resultado.messageId || null });
    } catch (error) {
        console.error('❌ [Divulgação] Erro no envio manual:', error.message);
        res.status(500).json({ error: 'Erro ao enviar o e-mail de divulgação.' });
    }
});

// ============================================================
// T004b — EMAIL RÁPIDO PARA PROPONENTE (via painel admin)
// ============================================================

app.post('/api/admin/email-rapido', async (req, res) => {
    const { to, nome, assunto, mensagem, linkLabel, linkUrl } = req.body;
    if (!to || !assunto || !mensagem) {
        return res.status(400).json({ error: 'Destinatário, assunto e mensagem são obrigatórios.' });
    }
    const apiKey = limparConfiguracaoBrevo(process.env.BREVO_API_KEY);
    const senderEmail = obterRemetenteBrevo();
    if (!apiKey) return res.status(500).json({ error: 'Serviço de e-mail não configurado.' });

    const mensagemEscapada = escapeHtml(mensagem).replace(/\n/g, '<br>');
    const mensagemHtml = linkLabel && linkUrl
        ? mensagemEscapada.replace(
            escapeHtml(linkLabel),
            `<a href="${escapeHtml(linkUrl)}" style="color:#2563eb;font-weight:600;text-decoration:underline" target="_blank" rel="noopener noreferrer">${escapeHtml(linkLabel)}</a>`
        )
        : mensagemEscapada;

    const htmlContent = `
    <div style="font-family:sans-serif;max-width:620px;margin:auto;border:1px solid #ddd;border-radius:10px;overflow:hidden;color:#333">
        <div style="background:linear-gradient(135deg,#667eea,#764ba2);padding:22px 28px">
            <h2 style="margin:0;color:#fff;font-size:18px">DAC — Departamento Artístico Cultural</h2>
            <p style="margin:4px 0 0;color:rgba(255,255,255,.8);font-size:12px">UFSC — Secretaria de Cultura, Arte e Esporte</p>
        </div>
        <div style="padding:28px">
            <p style="font-size:15px">Olá, <strong>${nome || 'Proponente'}</strong>!</p>
            <div style="font-size:14px;color:#444;line-height:1.8;margin:18px 0;white-space:pre-wrap">${mensagemHtml}</div>
            <hr style="border:0;border-top:1px solid #eee;margin:24px 0">
            <p style="font-size:13px;color:#555">Em caso de dúvidas, entre em contato diretamente com a equipe do DAC pelo e-mail <a href="mailto:pautas.dac@contato.ufsc.br" style="color:#764ba2;font-weight:bold;">pautas.dac@contato.ufsc.br</a>.</p>
            <p style="font-size:11px;color:#aaa;margin-top:20px">
                UFSC — Secretaria de Cultura, Arte e Esporte · Departamento Artístico Cultural (DAC)<br>
                Rua Desembargador Vitor Lima, 117 — Trindade — CEP 88040-400 — Florianópolis/SC
            </p>
        </div>
    </div>`;

    try {
        await axios.post('https://api.brevo.com/v3/smtp/email', {
            sender: { name: BREVO_SENDER_NAME, email: senderEmail },
            to: [{ email: to, name: nome || to }],
            replyTo: { email: BREVO_REPLY_TO, name: BREVO_SENDER_NAME },
            subject: assunto,
            htmlContent
        }, { headers: { 'api-key': apiKey, 'Content-Type': 'application/json' } });
        console.log(`✅ E-mail rápido enviado para ${to}`);
        res.json({ success: true });
    } catch (e) {
        console.error(`❌ Erro ao enviar e-mail rápido para ${to}:`, e.response?.data || e.message);
        res.status(500).json({ error: e.response?.data?.message || e.message });
    }
});

// ============================================================
// T005 — ENVIO DE TERMOS DIGITAIS POR E-MAIL (BREVO)
// ============================================================

app.post('/api/enviar-termos-digitais', async (req, res) => {
    const { inscricoes } = req.body;
    if (!Array.isArray(inscricoes) || inscricoes.length === 0) {
        return res.status(400).json({ error: 'Nenhuma inscrição selecionada.' });
    }
    const apiKey = limparConfiguracaoBrevo(process.env.BREVO_API_KEY);
    const senderEmail = obterRemetenteBrevo();
    if (!apiKey) return res.status(500).json({ error: 'Serviço de e-mail não configurado.' });

    const locaisNomes = { teatro: 'Teatro Carmen Fossari', igrejinha: 'Igrejinha da UFSC' };
    let enviados = 0, erros = 0;

    for (const insc of inscricoes) {
        const { nome, email, evento, local } = insc;
        if (!email) { erros++; continue; }
        const localNome = locaisNomes[(local || 'teatro').toLowerCase()] || 'Teatro Carmen Fossari';

        const htmlContent = `
        <div style="font-family: sans-serif; max-width: 650px; margin: auto; border: 1px solid #ddd; padding: 30px; border-radius: 10px; color: #333;">
            <div style="text-align: center; margin-bottom: 25px;">
                <h2 style="color: #764ba2;">Termo de Autorização para Ocupação de Espaço</h2>
                <p style="color: #666; font-size: 13px;">UFSC — Departamento Artístico Cultural (DAC)</p>
            </div>
            <p>Olá, <strong>${nome || 'Proponente'}</strong>,</p>
            <p>Sua proposta <strong>"${evento || 'N/A'}"</strong> foi selecionada para o uso do espaço <strong>${localNome}</strong>.</p>
            <p>Para formalizar a ocupação, é necessário que você assine digitalmente o <strong>Termo de Autorização de Ocupação dos Espaços do DAC</strong>.</p>
            <div style="background: #f8f9fa; border: 1px solid #eee; border-radius: 8px; padding: 20px; margin: 25px 0;">
                <h3 style="margin-top: 0; font-size: 15px; color: #333;">Próximos passos:</h3>
                <ol style="font-size: 14px; line-height: 2;">
                    <li>Acesse o link de assinatura que será enviado em seguida pela equipe do DAC.</li>
                    <li>Leia atentamente todas as cláusulas do termo.</li>
                    <li>Assine digitalmente e envie de volta para confirmação.</li>
                </ol>
            </div>
            <p>Em caso de dúvidas, entre em contato diretamente com a equipe do DAC pelo e-mail <a href="mailto:pautas.dac@contato.ufsc.br" style="color:#764ba2;font-weight:bold;">pautas.dac@contato.ufsc.br</a>.</p>
            <hr style="border: 0; border-top: 1px solid #eee; margin: 25px 0;">
            <p style="font-size: 12px; color: #888;">
                UFSC — Secretaria de Cultura, Arte e Esporte<br>
                Departamento Artístico Cultural (DAC)<br>
                Praça Santos Dumont — Rua Desembargador Vitor Lima, 117 — Trindade — CEP 88040-400 — Florianópolis/SC
            </p>
        </div>`;

        const htmlAdmin = `
        <div style="font-family:sans-serif;max-width:650px;margin:auto;border:1px solid #ddd;border-radius:12px;overflow:hidden;color:#333">
            <div style="background:linear-gradient(135deg,#667eea,#764ba2);padding:24px 28px;text-align:center">
                <h2 style="margin:0;color:#fff;font-size:19px">Termo de Autorização enviado</h2>
                <p style="margin:6px 0 0;color:rgba(255,255,255,.8);font-size:13px">Notificação administrativa — DAC/UFSC</p>
            </div>
            <div style="padding:28px">
                <p style="font-size:15px;margin-top:0">O Termo de Autorização foi enviado ao proponente para leitura e assinatura digital.</p>
                <div style="background:#f8f9fb;border:1px solid #e5e7eb;border-radius:8px;padding:16px 18px;margin:20px 0">
                    <p style="margin:0 0 8px;font-size:13px;color:#555"><strong>Proponente:</strong> ${escapeHtml(nome || 'N/A')}</p>
                    <p style="margin:0 0 8px;font-size:13px;color:#555"><strong>E-mail:</strong> ${escapeHtml(email)}</p>
                    <p style="margin:0 0 8px;font-size:13px;color:#555"><strong>Evento:</strong> ${escapeHtml(evento || 'N/A')}</p>
                    <p style="margin:0;font-size:13px;color:#555"><strong>Local:</strong> ${escapeHtml(localNome)}</p>
                </div>
                <p style="font-size:13px;color:#555;line-height:1.6;margin:0">A mensagem completa, com o link para abrir o termo, foi encaminhada somente ao proponente.</p>
            </div>
        </div>`;

        try {
            await axios.post('https://api.brevo.com/v3/smtp/email', {
                sender: { name: BREVO_SENDER_NAME, email: senderEmail },
                to: [{ email: email, name: nome || email }],
                replyTo: { email: BREVO_REPLY_TO, name: BREVO_SENDER_NAME },
                subject: `Termo de Autorização — ${evento || 'Seu Projeto'} — DAC/UFSC`,
                htmlContent
            }, {
                headers: { 'api-key': apiKey, 'Content-Type': 'application/json' }
            });
            enviados++;
            console.log(`✅ Termo enviado para ${email}`);
            try {
                await axios.post('https://api.brevo.com/v3/smtp/email', {
                    sender: { name: BREVO_SENDER_NAME, email: senderEmail },
                    to: [{ email: 'pautas.dac@contato.ufsc.br', name: 'DAC - UFSC' }],
                    replyTo: { email: BREVO_REPLY_TO, name: BREVO_SENDER_NAME },
                    subject: `📩 Termo enviado: ${evento || 'Seu Projeto'} — ${nome || ''} — DAC/UFSC`,
                    htmlContent: htmlAdmin
                }, {
                    headers: { 'api-key': apiKey, 'Content-Type': 'application/json' }
                });
                console.log(`✅ Notificação administrativa do termo enviada para ${email}`);
            } catch (adminError) {
                console.error(`⚠️ Termo enviado para ${email}, mas a notificação ao DAC falhou:`, adminError.response?.data || adminError.message);
            }
        } catch (e) {
            erros++;
            console.error(`❌ Erro ao enviar termo para ${email}:`, e.response?.data || e.message);
        }
    }

    res.json({ success: true, enviados, erros, total: inscricoes.length });
});

// ============================================================
// T005b — ENVIO DO TERMO ASSINADO EM PDF
// ============================================================

app.post('/api/enviar-termo-assinado', async (req, res) => {
    const { id, email, nome, evento, fileName, pdfBase64, termoDados } = req.body || {};
    const normalizedEmail = String(email || '').trim().toLowerCase();
    const apiKey = limparConfiguracaoBrevo(process.env.BREVO_API_KEY);
    const senderEmail = obterRemetenteBrevo();

    if (!normalizedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
        return res.status(400).json({ error: 'Informe um e-mail válido para o envio.' });
    }
    if (!pdfBase64 || typeof pdfBase64 !== 'string') {
        return res.status(400).json({ error: 'O PDF assinado não foi recebido.' });
    }
    if (!apiKey) {
        return res.status(500).json({ error: 'Serviço de e-mail não configurado.' });
    }

    let inscricaoParaSalvarTermo = null;
    // Quando o termo veio de uma inscrição, o destinatário deve ser o e-mail original.
    if (id) {
        const inscricoes = await getAgendamentos();
        inscricaoParaSalvarTermo = inscricoes.find(item => String(item.id) === String(id))
            || await buscarDadosInscricaoForms(String(id));
        if (!inscricaoParaSalvarTermo) {
            return res.status(404).json({ error: 'Inscrição não encontrada.' });
        }
        const emailOriginal = String(inscricaoParaSalvarTermo.email || '').trim().toLowerCase();
        if (emailOriginal && emailOriginal !== normalizedEmail) {
            return res.status(400).json({ error: 'O e-mail informado não corresponde ao e-mail da inscrição.' });
        }
    }

    const cleanBase64 = pdfBase64.replace(/^data:application\/pdf;base64,/, '').replace(/\s/g, '');
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleanBase64)) {
        return res.status(400).json({ error: 'Formato do PDF inválido.' });
    }

    const pdfBuffer = Buffer.from(cleanBase64, 'base64');
    if (pdfBuffer.length === 0 || pdfBuffer.length > 8 * 1024 * 1024) {
        return res.status(400).json({ error: 'O PDF precisa ter entre 1 byte e 8 MB.' });
    }

    const safeFileName = String(fileName || 'Termo_DAC_2026.pdf')
        .replace(/[^a-zA-Z0-9_.-]/g, '_')
        .slice(0, 180) || 'Termo_DAC_2026.pdf';
    let termoPdfPersistido = null;
    if (id) {
        if (!blobStorageReady) {
            return res.status(503).json({ error: 'O PDF do termo não pode ser preservado porque o armazenamento privado não está configurado.' });
        }
        try {
            const pathname = `termos/assinados/${randomUUID()}-${safeFileName}`;
            const uploaded = await putBlob(pathname, pdfBuffer, blobOptions({
                access: 'private',
                addRandomSuffix: false,
                contentType: 'application/pdf'
            }));
            termoPdfPersistido = {
                pathname: uploaded.pathname,
                blobUrl: uploaded.url,
                fileName: safeFileName,
                storedAt: new Date().toISOString()
            };
            const referenciaSalva = await salvarReferenciaPdfTermo(String(id), termoPdfPersistido);
            if (!referenciaSalva) {
                await deleteBlob(uploaded.url, blobOptions()).catch(() => null);
                return res.status(500).json({ error: 'O PDF foi recebido, mas não foi possível vinculá-lo à inscrição.' });
            }
        } catch (error) {
            console.error('❌ [Termo] Falha ao preservar PDF assinado no armazenamento privado:', error.message);
            return res.status(503).json({ error: 'Não foi possível preservar o PDF assinado. O termo não foi enviado; tente novamente.' });
        }
    }
    const nomeSeguro = escapeHtml(nome || 'Proponente');
    const eventoSeguro = escapeHtml(evento || 'Seu projeto');
    const emailSeguro = escapeHtml(normalizedEmail);
    const idSeguro = escapeHtml(id || 'Não informado');
    const dataEventoSeguro = escapeHtml(termoDados?.dataHorarioEvento || 'Não informado');
    const attachment = [{
        content: pdfBuffer.toString('base64'),
        name: safeFileName
    }];

    const htmlContent = `
    <div style="font-family:sans-serif;max-width:650px;margin:auto;border:1px solid #ddd;border-radius:12px;overflow:hidden;color:#333">
        <div style="background:linear-gradient(135deg,#667eea,#764ba2);padding:24px 28px">
            <h2 style="margin:0;color:#fff;font-size:19px">Termo de Autorização Assinado</h2>
            <p style="margin:6px 0 0;color:rgba(255,255,255,.85);font-size:13px">UFSC — Departamento Artístico Cultural (DAC)</p>
        </div>
        <div style="padding:26px 28px">
            <p style="font-size:15px">Olá, <strong>${nomeSeguro}</strong>!</p>
            <p style="font-size:14px;color:#555;line-height:1.7">
                Conforme sua autorização, segue em anexo o PDF do Termo de Autorização assinado digitalmente
                referente ao evento <strong>${eventoSeguro}</strong>.
            </p>
            <p style="font-size:13px;color:#666">O mesmo documento foi encaminhado ao DAC para registro.</p>
            <p style="font-size:13px;color:#555">Em caso de dúvidas, entre em contato com
                <a href="mailto:pautas.dac@contato.ufsc.br" style="color:#764ba2;font-weight:bold">pautas.dac@contato.ufsc.br</a>.
            </p>
            <hr style="border:0;border-top:1px solid #eee;margin:24px 0">
            <p style="font-size:11px;color:#aaa">
                UFSC — Secretaria de Cultura, Arte e Esporte · Departamento Artístico Cultural (DAC)<br>
                Rua Desembargador Vitor Lima, 117 — Trindade — CEP 88040-400 — Florianópolis/SC
            </p>
        </div>
    </div>`;

    const textContentProponente = [
        `Olá, ${nome || 'Proponente'}!`,
        '',
        `Conforme sua autorização, segue em anexo o PDF do Termo de Autorização assinado digitalmente referente ao evento ${evento || 'Seu projeto'}.`,
        'O mesmo documento foi encaminhado ao DAC para registro.',
        '',
        'Em caso de dúvidas, entre em contato com pautas.dac@contato.ufsc.br.'
    ].join('\n');

    const htmlContentDac = `
    <div style="font-family:sans-serif;max-width:650px;margin:auto;border:1px solid #ddd;border-radius:12px;overflow:hidden;color:#333">
        <div style="background:linear-gradient(135deg,#667eea,#764ba2);padding:24px 28px">
            <h2 style="margin:0;color:#fff;font-size:19px">Termo de Autorização Assinado</h2>
            <p style="margin:6px 0 0;color:rgba(255,255,255,.85);font-size:13px">Notificação administrativa — DAC/UFSC</p>
        </div>
        <div style="padding:26px 28px">
            <p style="font-size:15px">O proponente preencheu, confirmou ciência e enviou o Termo de Autorização assinado digitalmente.</p>
            <div style="background:#f8f9fb;border:1px solid #e5e7eb;border-radius:8px;padding:16px 18px;margin:20px 0">
                <p style="margin:0 0 8px;font-size:13px"><strong>Proponente:</strong> ${nomeSeguro}</p>
                <p style="margin:0 0 8px;font-size:13px"><strong>E-mail:</strong> ${emailSeguro}</p>
                <p style="margin:0 0 8px;font-size:13px"><strong>Evento:</strong> ${eventoSeguro}</p>
                <p style="margin:0 0 8px;font-size:13px"><strong>Data/horário informado:</strong> ${dataEventoSeguro}</p>
                <p style="margin:0;font-size:13px"><strong>Identificador da inscrição:</strong> ${idSeguro}</p>
            </div>
            <p style="font-size:14px;color:#555;line-height:1.7">O PDF assinado segue anexado para registro e continuidade da análise pela equipe do DAC.</p>
            <hr style="border:0;border-top:1px solid #eee;margin:24px 0">
            <p style="font-size:11px;color:#aaa">
                UFSC — Secretaria de Cultura, Arte e Esporte · Departamento Artístico Cultural (DAC)<br>
                Rua Desembargador Vitor Lima, 117 — Trindade — CEP 88040-400 — Florianópolis/SC
            </p>
        </div>
    </div>`;

    const textContentDac = [
        'Termo de Autorização Assinado — Notificação administrativa DAC/UFSC',
        '',
        'O proponente preencheu, confirmou ciência e enviou o Termo de Autorização assinado digitalmente.',
        '',
        `Proponente: ${nome || 'Não informado'}`,
        `E-mail: ${normalizedEmail}`,
        `Evento: ${evento || 'Não informado'}`,
        `Data/horário informado: ${termoDados?.dataHorarioEvento || 'Não informado'}`,
        `Identificador da inscrição: ${id || 'Não informado'}`,
        '',
        'O PDF assinado segue anexado para registro e continuidade da análise pela equipe do DAC.'
    ].join('\n');

    try {
        await axios.post('https://api.brevo.com/v3/smtp/email', {
            sender: { name: BREVO_SENDER_NAME, email: senderEmail },
            to: [{ email: normalizedEmail, name: nome || normalizedEmail }],
            replyTo: { email: BREVO_REPLY_TO, name: BREVO_SENDER_NAME },
            subject: `📄 Termo Assinado — ${evento || 'Projeto DAC'} — DAC/UFSC`,
            htmlContent,
            textContent: textContentProponente,
            attachment
        }, { headers: { 'api-key': apiKey, 'Content-Type': 'application/json' } });

        let dacEmailSent = true;
        try {
            await axios.post('https://api.brevo.com/v3/smtp/email', {
                sender: { name: BREVO_SENDER_NAME, email: senderEmail },
                to: [{ email: BREVO_REPLY_TO, name: 'DAC - UFSC' }],
                replyTo: { email: BREVO_REPLY_TO, name: BREVO_SENDER_NAME },
                subject: `✅ Termo assinado — ${evento || 'Projeto DAC'} — ${nome || 'Proponente'}`,
                htmlContent: htmlContentDac,
                textContent: textContentDac,
                attachment
            }, { headers: { 'api-key': apiKey, 'Content-Type': 'application/json' } });
            console.log(`✅ [Termo] Notificação administrativa enviada para o DAC: ${normalizedEmail}`);
        } catch (e) {
            dacEmailSent = false;
            console.error(`❌ [Termo] PDF enviado ao proponente, mas falha ao notificar o DAC:`, e.response?.data || e.message);
        }

        let statusSaved = true;
        let calendarDescriptionUpdated = null;
        let calendarContactNote = null;
        if (id) {
            const camposPermitidos = [
                'espacoTeatro', 'espacoIgreja', 'nomeEvento', 'dataHorarioEvento',
                'outrasInformacoes', 'nomeCompleto', 'cpfCnpj', 'rg', 'telefone',
                'email', 'endereco', 'numero', 'apartamento', 'bairro', 'cidade'
            ];
            const dadosSalvos = {};
            if (termoDados && typeof termoDados === 'object') {
                camposPermitidos.forEach(campo => {
                    if (typeof termoDados[campo] === 'string' || typeof termoDados[campo] === 'boolean') {
                        dadosSalvos[campo] = termoDados[campo];
                    }
                });
            }
            const dadosTermo = {
                termoAssinado: true,
                termoAssinadoEm: new Date().toISOString(),
                termoDados: dadosSalvos,
                ...(termoPdfPersistido ? { termoPdf: termoPdfPersistido } : {})
            };
            statusSaved = String(id).startsWith('forms_')
                ? await saveTermoLegada(String(id), dadosTermo)
                : await updateAgendamento(id, dadosTermo);
            if (!statusSaved) {
                console.error(`❌ [Termo] PDF enviado, mas não foi possível salvar termoAssinado para a inscrição ${id}.`);
            }

            if (statusSaved && !String(id).startsWith('forms_')) {
                const agendamento = (await getAgendamentos())
                    .find(item => String(item.id) === String(id));
                if (agendamento) {
                    if (agendamento.inscricaoTeste === true) {
                        calendarDescriptionUpdated = await atualizarCalendarioComSinopseInscricao(agendamento);
                    }
                    calendarContactNote = await sincronizarNotaContatoCalendario(agendamento);
                }
            }
        }

        console.log(`✅ Termo assinado enviado para ${normalizedEmail}; notificação administrativa separada: ${dacEmailSent ? 'enviada' : 'falhou'}`);
        res.json({
            success: true,
            statusSaved,
            dacEmailSent,
            calendarDescriptionUpdated,
            calendarContactNote,
            termPdfStored: Boolean(termoPdfPersistido)
        });
    } catch (e) {
        console.error(`❌ Erro ao enviar termo assinado para ${normalizedEmail}:`, e.response?.data || e.message);
        res.status(500).json({ error: e.response?.data?.message || 'Não foi possível enviar o PDF por e-mail.' });
    }
});

app.post('/api/enviar-links-termo', async (req, res) => {
    const { emails, observacao, baseUrl, id: requestedId } = req.body || {};
    if ((!Array.isArray(emails) || emails.length === 0) && !requestedId) {
        return res.status(400).json({ error: 'Nenhum e-mail ou inscrição informada.' });
    }
    const apiKey = limparConfiguracaoBrevo(process.env.BREVO_API_KEY);
    const senderEmail = obterRemetenteBrevo();
    if (!apiKey) return res.status(500).json({ error: 'Serviço de e-mail não configurado.' });

    const inscricoes = await getAgendamentos();
    const origin = obterOrigemPublicaTermo(req, baseUrl);
    if (!origin) {
        return res.status(400).json({
            error: 'O envio do termo precisa ser feito pela aplicação publicada. O endereço de preview do Replit não pode ser usado no link enviado.'
        });
    }

    let enviados = 0, erros = 0;
    const naoEncontrados = [];
    const detalhes = [];

    const emailSolicitado = Array.isArray(emails) ? String(emails[0] || '').trim().toLowerCase() : '';
    const destinatarios = requestedId
        ? [{ id: String(requestedId), email: emailSolicitado }]
        : emails.map(email => ({ id: '', email }));

    for (const destinatario of destinatarios) {
        const email = String(destinatario.email || '').trim().toLowerCase();
        const idSolicitado = String(destinatario.id || '').trim();
        if (!email && !idSolicitado) continue;
        let insc = idSolicitado
            ? (inscricoes.find(p => String(p.id) === idSolicitado) || await buscarDadosInscricaoForms(idSolicitado))
            : inscricoes.find(p => (p.email || '').trim().toLowerCase() === email)
                || await buscarInscricaoFormsPorEmail(email);
        if (!insc && idSolicitado && email) {
            insc = inscricoes.find(p => (p.email || '').trim().toLowerCase() === email)
                || await buscarInscricaoFormsPorEmail(email);
        }
        if (!insc) {
            naoEncontrados.push(email || idSolicitado);
            detalhes.push({ email: email || null, id: idSolicitado || null, status: 'nao_encontrado' });
            continue;
        }

        const { nome, evento, localNome, local, id } = insc;
        const emailDestino = String(insc.email || email).trim().toLowerCase();
        if (!emailDestino) {
            naoEncontrados.push(id);
            detalhes.push({ email: null, id, status: 'sem_email' });
            continue;
        }
        const localExibir = localNome || (local === 'igrejinha' ? 'Igrejinha da UFSC' : 'Teatro Carmen Fossari');
        const termoUrl = `${origin}/termo?id=${encodeURIComponent(id)}`;

        const observacaoLimpa = escapeHtml(observacao || '').replace(/\n/g, '<br>');
        const obsBlock = observacaoLimpa ? `
            <div style="background:#f8f9fa;border-left:3px solid #764ba2;padding:12px 14px;margin:20px 0">
                <p style="margin:0 0 4px;font-size:13px;font-weight:700;color:#555">Mensagem da equipe do DAC</p>
                <p style="margin:0;font-size:14px;color:#555;line-height:1.6">${observacaoLimpa}</p>
            </div>` : '';

        const htmlContent = `
        <div style="font-family:Arial,sans-serif;max-width:620px;margin:auto;border:1px solid #ddd;border-radius:8px;overflow:hidden;color:#333">
            <div style="background:#f7f7fb;padding:20px 24px;border-bottom:1px solid #e5e7eb">
                <h2 style="margin:0;color:#4b3b80;font-size:19px">DAC — Departamento Artístico Cultural</h2>
                <p style="margin:6px 0 0;color:#666;font-size:12px">UFSC — Secretaria de Cultura, Arte e Esporte</p>
            </div>
            <div style="padding:24px">
                <p style="font-size:15px">Olá, <strong>${escapeHtml(nome || 'Proponente')}</strong>,</p>
                <p style="font-size:14px;color:#555;line-height:1.7">
                    Informamos que sua proposta inscrita no <strong>Edital nº 002/2026/DAC/SeCArtE/UFSC</strong> foi <strong>aprovada</strong>.
                </p>
                <p style="font-size:14px;color:#555;line-height:1.7">
                    Conforme previsto no item <strong>13.1.1 do Edital</strong>, encaminhamos, abaixo, o link para acesso ao <strong>Termo de Autorização para Ocupação dos Espaços do DAC</strong>.
                </p>
                <p style="font-size:14px;color:#555;line-height:1.7">
                    Solicitamos, por gentileza, que os dados referentes à reserva sejam conferidos e, após a leitura dos termos e condições para utilização do espaço, que seja assinalada a opção de ciência do Termo, para que possamos dar continuidade ao processo de reserva.
                </p>
                <p style="font-size:14px;color:#555;line-height:1.7;margin-bottom:20px">
                    Permanecemos à disposição para quaisquer esclarecimentos.<br><br>
                    Atenciosamente,<br>
                    <strong>Equipe DAC</strong>
                </p>
                <div style="background:#f8f9fb;border:1px solid #e5e7eb;border-radius:6px;padding:14px 16px;margin:18px 0">
                    <p style="margin:0 0 6px;font-size:13px;color:#666"><strong>Evento:</strong> ${escapeHtml(evento || 'N/A')}</p>
                    <p style="margin:0;font-size:13px;color:#666"><strong>Local:</strong> ${escapeHtml(localExibir)}</p>
                </div>
                ${obsBlock}
                <div style="text-align:center;margin:26px 0 22px">
                    <a href="${escapeHtml(termoUrl)}" style="display:inline-block;background-color:#5b3f92;color:#ffffff;text-decoration:none;font-size:15px;font-weight:700;line-height:1;padding:15px 25px;border-radius:6px;box-shadow:0 2px 5px rgba(91,63,146,.25)">Abrir o Termo Digital</a>
                </div>
                <p style="font-size:13px;color:#555">Em caso de dúvidas, entre em contato diretamente com a equipe do DAC pelo e-mail <a href="mailto:pautas.dac@contato.ufsc.br" style="color:#764ba2;font-weight:bold;">pautas.dac@contato.ufsc.br</a>.</p>
                <hr style="border:0;border-top:1px solid #eee;margin:24px 0">
                <p style="font-size:11px;color:#aaa;text-align:center">
                    UFSC — Secretaria de Cultura, Arte e Esporte · Departamento Artístico Cultural (DAC)<br>
                    Rua Desembargador Vitor Lima, 117 — Trindade — CEP 88040-400 — Florianópolis/SC
                </p>
            </div>
        </div>`;

        const textContent = [
            `Olá, ${nome || 'Proponente'},`,
            '',
            'Informamos que sua proposta inscrita no Edital nº 002/2026/DAC/SeCArtE/UFSC foi aprovada.',
            '',
            'Conforme previsto no item 13.1.1 do Edital, encaminhamos, abaixo, o link para acesso ao Termo de Autorização para Ocupação dos Espaços do DAC.',
            '',
            'Solicitamos, por gentileza, que os dados referentes à reserva sejam conferidos e, após a leitura dos termos e condições para utilização do espaço, que seja assinalada a opção de ciência do Termo, para que possamos dar continuidade ao processo de reserva.',
            '',
            'Permanecemos à disposição para quaisquer esclarecimentos.',
            '',
            'Atenciosamente,',
            'Equipe DAC',
            '',
            `Evento: ${evento || 'N/A'}`,
            `Local: ${localExibir}`,
            '',
            'Abrir o Termo Digital:',
            termoUrl,
            observacao ? `\nMensagem da equipe do DAC:\n${observacao}` : '',
            '',
            'Em caso de dúvidas, entre em contato com pautas.dac@contato.ufsc.br.'
        ].join('\n');

        const htmlAdmin = `
        <div style="font-family:sans-serif;max-width:650px;margin:auto;border:1px solid #ddd;border-radius:12px;overflow:hidden;color:#333">
            <div style="background:linear-gradient(135deg,#667eea,#764ba2);padding:24px 28px;text-align:center">
                <h2 style="margin:0;color:#fff;font-size:19px">Termo Digital enviado</h2>
                <p style="margin:6px 0 0;color:rgba(255,255,255,.8);font-size:13px">Notificação administrativa — DAC/UFSC</p>
            </div>
            <div style="padding:28px">
                <p style="font-size:15px;margin-top:0">O link do Termo Digital foi enviado ao proponente para conferência e assinatura.</p>
                <div style="background:#f8f9fb;border:1px solid #e5e7eb;border-radius:8px;padding:16px 18px;margin:20px 0">
                    <p style="margin:0 0 8px;font-size:13px;color:#555"><strong>Proponente:</strong> ${escapeHtml(nome || 'N/A')}</p>
                    <p style="margin:0 0 8px;font-size:13px;color:#555"><strong>E-mail:</strong> ${escapeHtml(emailDestino)}</p>
                    <p style="margin:0 0 8px;font-size:13px;color:#555"><strong>Evento:</strong> ${escapeHtml(evento || 'N/A')}</p>
                    <p style="margin:0;font-size:13px;color:#555"><strong>Local:</strong> ${escapeHtml(localExibir)}</p>
                </div>
                <p style="font-size:13px;color:#555;line-height:1.6;margin:0">A mensagem completa, com o link para abrir o termo, foi encaminhada somente ao proponente.</p>
            </div>
        </div>`;

        try {
            const respostaBrevo = await axios.post('https://api.brevo.com/v3/smtp/email', {
                sender: { name: BREVO_SENDER_NAME, email: senderEmail },
                to: [{ email: emailDestino, name: nome || emailDestino }],
                replyTo: { email: BREVO_REPLY_TO, name: BREVO_SENDER_NAME },
                subject: `Seu Termo Digital — ${evento || 'Projeto DAC'} — DAC/UFSC`,
                htmlContent,
                textContent
            }, { headers: { 'api-key': apiKey, 'Content-Type': 'application/json' } });
            let dacEmailSent = true;
            try {
                await axios.post('https://api.brevo.com/v3/smtp/email', {
                    sender: { name: BREVO_SENDER_NAME, email: senderEmail },
                    to: [{ email: BREVO_REPLY_TO, name: 'DAC - UFSC' }],
                    replyTo: { email: BREVO_REPLY_TO, name: BREVO_SENDER_NAME },
                    subject: `📩 Termo Digital enviado: ${evento || 'Projeto DAC'} — ${nome || ''} — DAC/UFSC`,
                    htmlContent: htmlAdmin
                }, { headers: { 'api-key': apiKey, 'Content-Type': 'application/json' } });
            } catch (adminError) {
                dacEmailSent = false;
                console.error(`⚠️ Termo Digital enviado para ${emailDestino}, mas a notificação ao DAC falhou:`, adminError.response?.data || adminError.message);
            }
            enviados++;
            const termoLinkEnviadoEm = new Date().toISOString();
            // O envio do termo é a homologação: os horários bloqueiam de
            // vez para novas disputas a partir daqui.
            const statusAtualizado = id
                ? await updateAgendamento(id, { termoLinkEnviadoEm, horariosOficializados: true })
                : false;
            if (!statusAtualizado) {
                console.warn(`⚠️ Link do termo enviado, mas o estado não foi salvo para a inscrição ${id || '(sem ID)'}.`);
            }
            detalhes.push({ email: emailDestino, id, nome, evento, status: 'enviado', dacEmailSent, statusAtualizado });
            console.log(`✅ Link do termo aceito pelo Brevo para ${emailDestino} (inscrição ${id}) — messageId: ${respostaBrevo.data?.messageId || 'não informado'}; notificação administrativa: ${dacEmailSent ? 'enviada' : 'falhou'}`);
        } catch (e) {
            erros++;
            detalhes.push({ email: emailDestino, id, nome, evento, status: 'erro', msg: e.response?.data?.message || e.message });
            console.error(`❌ Erro ao enviar link para ${emailDestino}:`, e.response?.data || e.message);
        }
    }

    const resultado = { success: true, enviados, erros, naoEncontrados, detalhes, total: destinatarios.length };
    if (requestedId && enviados !== 1) {
        const mensagem = erros > 0
            ? 'O Brevo recusou o envio do link. Consulte os detalhes do erro e tente novamente.'
            : `A inscrição não foi localizada pelo identificador informado${emailSolicitado ? ` nem pelo e-mail ${emailSolicitado}` : ''}. Atualize a lista de inscrições e tente novamente.`;
        return res.status(erros > 0 ? 502 : 404).json({ ...resultado, success: false, error: mensagem });
    }
    res.json(resultado);
});

module.exports = app;

if (require.main === module) {
    const PORT = process.env.PORT || 5000;
    app.listen(PORT, '0.0.0.0', () => {
        console.log(`Servidor rodando em http://localhost:${PORT}`);
        verificarEnviosAutomaticosFormulario();
        setInterval(verificarEnviosAutomaticosFormulario, 60 * 1000);
    });
}
