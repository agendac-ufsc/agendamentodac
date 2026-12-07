const assert = require('node:assert/strict');
const test = require('node:test');
const {
    NOTE_DOMAINS,
    buildCalendarContactNoteText,
    isOfficialEventSummary,
    mergeCalendarAttachment,
    escapeDriveQueryValue,
    createCalendarContactNoteService
} = require('./calendar-contact-note');

const registration = () => ({
    id: 'insc-42',
    inscricaoTeste: true,
    termoAssinado: true,
    evento: 'Canções de Ninar Combate',
    etapas: { evento: [{ data: '2026-11-22', horario: '18:00 às 22:00' }] },
    termoDados: {
        nomeCompleto: 'Carme Teste',
        email: 'proponente@example.invalid',
        telefone: '(48) 99999-0000',
        cpfCnpj: 'não incluir',
        endereco: 'não incluir'
    }
});

test('a nota contém identificação do evento e somente os dados básicos de contato', () => {
    const text = buildCalendarContactNoteText(registration());

    assert.match(text, /22 de nov\. de 2026 \| Evento: Canções de Ninar Combate/);
    assert.match(text, /Proponente: Carme Teste/);
    assert.match(text, /E-mail: proponente@example\.invalid/);
    assert.match(text, /Contato: \(48\) 99999-0000/);
    assert.doesNotMatch(text, /cpf|cnpj|endereço|não incluir/i);
});

test('usa o telefone da inscrição quando o termo não contém telefone', () => {
    const agendamento = registration();
    agendamento.termoDados.telefone = '';
    agendamento.telefone = '(48) 98888-7777';

    const text = buildCalendarContactNoteText(agendamento);

    assert.match(text, /Contato: \(48\) 98888-7777/);
});

test('só as etapas Evento são selecionadas para receber a nota', () => {
    assert.equal(isOfficialEventSummary('Evento: Canções de Ninar Combate'), true);
    assert.equal(isOfficialEventSummary('Evento 2: Canções de Ninar Combate'), true);
    assert.equal(isOfficialEventSummary('Ensaio: Canções de Ninar Combate'), false);
    assert.equal(isOfficialEventSummary('Montagem: Canções de Ninar Combate'), false);
});

test('anexar a nota preserva anexos existentes e evita duplicar o mesmo Doc', () => {
    const existing = [{
        fileUrl: 'https://docs.google.com/document/d/outro-doc/edit',
        title: 'Outro documento',
        mimeType: 'application/vnd.google-apps.document'
    }];
    const file = {
        id: 'nota-42',
        name: 'Notas - Evento: Canções de Ninar Combate',
        mimeType: 'application/vnd.google-apps.document',
        webViewLink: 'https://docs.google.com/document/d/nota-42/edit'
    };
    const first = mergeCalendarAttachment(existing, file);
    const second = mergeCalendarAttachment(first.attachments, file);

    assert.equal(first.added, true);
    assert.equal(first.attachments.length, 2);
    assert.equal(first.attachments[0], existing[0]);
    assert.equal(second.added, false);
    assert.equal(second.attachments.length, 2);
});

test('a consulta de metadados escapa valores do Drive sem alterar identificadores simples', () => {
    assert.equal(escapeDriveQueryValue('folder-42'), 'folder-42');
    assert.equal(escapeDriveQueryValue("folder'42\\end"), "folder\\'42\\\\end");
});

test('cria uma nota uma vez, compartilha por domínio e anexa somente ao evento principal', async () => {
    const agendamento = registration();
    agendamento.inscricaoTeste = false;
    agendamento.termoAssinado = 'true';
    const files = new Map();
    const permissions = [];
    const events = new Map([
        ['evento-1', {
            id: 'evento-1',
            calendarId: 'calendar-1',
            summary: 'Evento: Canções de Ninar Combate',
            attachments: [{
                fileUrl: 'https://docs.google.com/document/d/manual/edit',
                title: 'Anexo anterior',
                mimeType: 'application/vnd.google-apps.document'
            }]
        }],
        ['ensaio-1', {
            id: 'ensaio-1',
            calendarId: 'calendar-1',
            summary: 'Ensaio: Canções de Ninar Combate',
            attachments: []
        }]
    ]);
    let nextFileId = 0;
    let documentText = '';
    let documentUpdates = 0;
    let eventPatches = 0;
    let permissionCreates = 0;

    const drive = {
        files: {
            get: async ({ fileId }) => {
                const file = files.get(fileId);
                if (!file) throw Object.assign(new Error('not found'), { code: 404 });
                return { data: file };
            },
            list: async ({ q }) => ({
                data: {
                    files: [...files.values()].filter(file => (
                        q.includes(`value='${agendamento.id}'`)
                        && file.appProperties?.dac_note_type === 'calendar_contact_note'
                    ))
                }
            }),
            create: async ({ requestBody }) => {
                const file = {
                    id: `doc-${++nextFileId}`,
                    name: requestBody.name,
                    mimeType: requestBody.mimeType,
                    webViewLink: `https://docs.google.com/document/d/doc-${nextFileId}/edit`,
                    appProperties: requestBody.appProperties
                };
                files.set(file.id, file);
                return { data: file };
            }
        },
        permissions: {
            list: async () => ({ data: { permissions: [...permissions] } }),
            create: async ({ requestBody }) => {
                permissionCreates++;
                const permission = { id: `permission-${permissionCreates}`, ...requestBody };
                permissions.push(permission);
                return { data: permission };
            }
        }
    };
    const docs = {
        documents: {
            get: async () => ({
                data: {
                    body: {
                        content: [{ endIndex: documentText.length + 2 }]
                    }
                }
            }),
            batchUpdate: async ({ requestBody }) => {
                documentUpdates++;
                for (const request of requestBody.requests) {
                    if (request.deleteContentRange) documentText = '';
                    if (request.insertText) documentText = request.insertText.text;
                }
            }
        }
    };
    const calendar = {
        events: {
            get: async ({ eventId }) => ({ data: events.get(eventId) }),
            patch: async ({ eventId, resource, supportsAttachments }) => {
                assert.equal(supportsAttachments, true);
                eventPatches++;
                events.set(eventId, { ...events.get(eventId), ...resource });
                return { data: events.get(eventId) };
            }
        }
    };
    const service = createCalendarContactNoteService({
        auth: { type: 'test-auth' },
        calendar,
        drive,
        docs,
        folderId: 'folder-42',
        listRegistrationEvents: async () => [...events.values()],
        saveNoteReference: async (id, calendarContactNote) => {
            assert.equal(id, agendamento.id);
            agendamento.calendarContactNote = calendarContactNote;
            return true;
        }
    });

    const first = await service.sync(agendamento);
    const second = await service.sync(agendamento);

    assert.equal(first.status, 'attached');
    assert.equal(first.attached, 1);
    assert.equal(second.status, 'attached');
    assert.equal(second.attached, 0);
    assert.equal(files.size, 1);
    assert.equal(permissions.length, NOTE_DOMAINS.length);
    assert.equal(permissionCreates, NOTE_DOMAINS.length);
    assert.ok(permissions.every(permission => permission.type === 'domain' && permission.role === 'reader' && permission.allowFileDiscovery === false));
    assert.equal(eventPatches, 1);
    assert.equal(events.get('evento-1').attachments.length, 2);
    assert.equal(events.get('ensaio-1').attachments.length, 0);
    assert.equal(documentUpdates, 2);
    assert.match(documentText, /proponente@example\.invalid/);
    assert.equal(agendamento.calendarContactNote.status, 'attached');
});

test('sincroniza termo assinado sem depender da flag interna de inscrição', async () => {
    const agendamento = { ...registration(), inscricaoTeste: false, termoAssinado: 'true' };
    let eventLookupCalled = false;
    const service = createCalendarContactNoteService({
        auth: { type: 'test-auth' },
        calendar: {},
        drive: {},
        docs: {},
        folderId: 'folder-42',
        listRegistrationEvents: async () => { eventLookupCalled = true; return []; },
        saveNoteReference: async () => true
    });
    const result = await service.sync(agendamento);
    assert.equal(eventLookupCalled, true);
    assert.equal(result.status, 'event_not_found');
});

test('persiste quais dados de contato faltam antes de criar a nota', async () => {
    const agendamento = registration();
    agendamento.termoDados.telefone = '';
    let savedNote;
    const service = createCalendarContactNoteService({
        auth: { type: 'test-auth' }, calendar: {}, drive: {}, docs: {}, folderId: 'folder-42',
        listRegistrationEvents: async () => [],
        saveNoteReference: async (_id, note) => { savedNote = note; return true; }
    });
    const result = await service.sync(agendamento);
    assert.equal(result.status, 'incomplete_contact');
    assert.deepEqual(result.missingFields, ['telefone']);
    assert.deepEqual(savedNote.missingFields, ['telefone']);
});

test('não cria nota se a pasta não estiver configurada ou o contato estiver incompleto', async () => {
    let driveCalls = 0;
    const service = createCalendarContactNoteService({
        auth: { type: 'test-auth' },
        calendar: {},
        drive: { files: { list: async () => { driveCalls++; } } },
        docs: {},
        folderId: '',
        listRegistrationEvents: async () => [],
        saveNoteReference: async () => true
    });
    const unconfigured = await service.sync(registration());
    assert.equal(unconfigured.status, 'not_configured');

    const incomplete = registration();
    incomplete.termoDados.telefone = '';
    const configuredService = createCalendarContactNoteService({
        auth: { type: 'test-auth' },
        calendar: {},
        drive: { files: { list: async () => { driveCalls++; } } },
        docs: {},
        folderId: 'folder-42',
        listRegistrationEvents: async () => [],
        saveNoteReference: async () => true
    });
    const result = await configuredService.sync(incomplete);
    assert.equal(result.status, 'incomplete_contact');
    assert.equal(driveCalls, 0);
});

test('separa a falha ao buscar o Doc e retorna apenas motivo seguro', async () => {
    let savedNote;
    const service = createCalendarContactNoteService({
        auth: { type: 'test-auth' }, calendar: {},
        drive: { files: { list: async () => {
            throw Object.assign(new Error('mensagem bruta que não deve sair'), {
                response: { status: 403, data: { error: { errors: [{ reason: 'storageQuotaExceeded' }] } } }
            });
        } } },
        docs: {}, folderId: 'folder-42',
        listRegistrationEvents: async () => [{ id: 'evento-1', calendarId: 'calendar-1', summary: 'Evento: Canções de Ninar Combate' }],
        saveNoteReference: async (_id, note) => { savedNote = note; return true; }
    });
    const result = await service.sync(registration());
    assert.equal(result.status, 'error');
    assert.equal(result.failedStep, 'find_document');
    assert.equal(result.errorCode, 403);
    assert.equal(result.errorReason, 'storage_quota_exceeded');
    assert.equal(Object.hasOwn(result, 'error'), false);
    assert.equal(savedNote.errorReason, 'storage_quota_exceeded');
    assert.doesNotMatch(JSON.stringify(result), /mensagem bruta|storageQuotaExceeded/);
});

test('separa a falha ao criar o Doc e converte permissão em categoria segura', async () => {
    const service = createCalendarContactNoteService({
        auth: { type: 'test-auth' }, calendar: {},
        drive: { files: {
            list: async () => ({ data: { files: [] } }),
            create: async () => {
                throw Object.assign(new Error('detalhe privado do Google'), {
                    response: { status: 403, data: { error: { errors: [{ reason: 'insufficientFilePermissions' }] } } }
                });
            }
        } },
        docs: {}, folderId: 'folder-42',
        listRegistrationEvents: async () => [{ id: 'evento-1', calendarId: 'calendar-1', summary: 'Evento: Canções de Ninar Combate' }],
        saveNoteReference: async () => true
    });
    const result = await service.sync(registration());
    assert.equal(result.status, 'error');
    assert.equal(result.failedStep, 'create_document');
    assert.equal(result.errorCode, 403);
    assert.equal(result.errorReason, 'permission_denied');
    assert.equal(Object.hasOwn(result, 'error'), false);
    assert.doesNotMatch(JSON.stringify(result), /detalhe privado|insufficientFilePermissions/);
});

test('normaliza motivos desconhecidos sem repassar conteúdo do provedor', async () => {
    const service = createCalendarContactNoteService({
        auth: { type: 'test-auth' }, calendar: {},
        drive: { files: { list: async () => {
            throw Object.assign(new Error('informação que não pode ser exposta'), {
                response: { status: 403, data: { error: { errors: [{ reason: '__proto__' }] } } }
            });
        } } },
        docs: {}, folderId: 'folder-42',
        listRegistrationEvents: async () => [{ id: 'evento-1', calendarId: 'calendar-1', summary: 'Evento: Canções de Ninar Combate' }],
        saveNoteReference: async () => true
    });
    const result = await service.sync(registration());
    assert.equal(result.errorReason, 'google_api_error');
    assert.doesNotMatch(JSON.stringify(result), /__proto__|informação que não pode ser exposta/);
});

test('cria a nota via webhook do Apps Script e anexa ao evento no Calendar mesmo sem folderId', async () => {
    let webhookCalledWith = null;
    let patchedAttachments = null;
    let savedNote = null;

    const service = createCalendarContactNoteService({
        auth: { type: 'test-auth' },
        calendar: {
            events: {
                get: async () => ({ data: { id: 'evento-1', attachments: [] } }),
                patch: async ({ resource }) => {
                    patchedAttachments = resource.attachments;
                    return { data: {} };
                }
            }
        },
        drive: {},
        docs: {},
        folderId: '',
        noteWebhookUrl: 'https://script.google.com/macros/s/test/exec',
        noteWebhookSecret: 'segredo-123',
        getAllowedReaderEmails: async () => [
            'Cristiano.Mariano@grad.ufsc.br',
            'tatiana.raquel@ufsc.br',
            'externo@gmail.com',
            'outro@hotmail.com'
        ],
        postNoteWebhook: async (url, payload) => {
            webhookCalledWith = { url, payload };
            return {
                success: true,
                id: 'doc-apps-script-1',
                name: payload.title,
                webViewLink: 'https://docs.google.com/document/d/doc-apps-script-1/edit'
            };
        },
        listRegistrationEvents: async () => [{ id: 'evento-1', calendarId: 'calendar-1', summary: 'Evento: Canções de Ninar Combate' }],
        saveNoteReference: async (_id, note) => { savedNote = note; return true; }
    });

    const result = await service.sync(registration());
    assert.equal(result.status, 'attached');
    assert.equal(result.attached, 1);
    assert.equal(webhookCalledWith.url, 'https://script.google.com/macros/s/test/exec');
    assert.equal(webhookCalledWith.payload.secret, 'segredo-123');
    assert.deepEqual(webhookCalledWith.payload.readerEmails, [
        'cristiano.mariano@grad.ufsc.br',
        'tatiana.raquel@ufsc.br'
    ]);
    assert.equal(patchedAttachments.length, 1);
    assert.equal(patchedAttachments[0].fileUrl, 'https://docs.google.com/document/d/doc-apps-script-1/edit');
    assert.equal(savedNote.status, 'attached');
    assert.equal(savedNote.driveFileId, 'doc-apps-script-1');
});

