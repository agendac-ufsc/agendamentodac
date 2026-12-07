const NOTE_DOC_MIME_TYPE = 'application/vnd.google-apps.document';
const NOTE_DOMAINS = Object.freeze(['ufsc.br', 'grad.ufsc.br']);
const NOTE_TYPE_PROPERTY = 'calendar_contact_note';

function cleanText(value) {
    return String(value ?? '')
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function formatNoteDate(value) {
    const text = cleanText(value);
    const match = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!match) return text;

    const [, year, month, day] = match;
    const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day), 12));
    if (Number.isNaN(date.getTime())) return text;
    return new Intl.DateTimeFormat('pt-BR', {
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        timeZone: 'UTC'
    }).format(date);
}

function getEventDateLabel(registration, termData) {
    const scheduledEvents = Array.isArray(registration?.etapas?.evento)
        ? registration.etapas.evento
        : registration?.etapas?.evento
            ? [registration.etapas.evento]
            : [];
    const dates = [...new Set(scheduledEvents
        .map(event => formatNoteDate(event?.data))
        .filter(Boolean))];

    return dates.length
        ? dates.join(', ')
        : cleanText(termData?.dataHorarioEvento);
}

function buildCalendarContactNoteText(registration) {
    const termData = registration?.termoDados || {};
    const eventName = cleanText(registration?.evento || termData.nomeEvento);
    const proposerName = cleanText(termData.nomeCompleto || registration?.nome);
    const email = cleanText(termData.email || registration?.email);
    const phone = cleanText(termData.telefone || registration?.telefone);
    if (!eventName || !proposerName || !email || !phone) return null;

    const date = getEventDateLabel(registration, termData);
    const heading = [date, `Evento: ${eventName}`].filter(Boolean).join(' | ');
    return [
        heading,
        '',
        `Proponente: ${proposerName}`,
        `E-mail: ${email}`,
        `Contato: ${phone}`,
        ''
    ].join('\n');
}

function isOfficialEventSummary(summary) {
    const stage = cleanText(summary).split(':', 1)[0];
    return /^evento(?:\s+\d+)?$/i.test(stage);
}

function mergeCalendarAttachment(attachments, file) {
    const fileUrl = cleanText(file?.webViewLink)
        || (file?.id ? `https://docs.google.com/document/d/${encodeURIComponent(file.id)}/edit` : '');
    if (!fileUrl) return { attachments: Array.isArray(attachments) ? attachments : [], added: false };

    const current = Array.isArray(attachments) ? attachments : [];
    const alreadyAttached = current.some(attachment => (
        cleanText(attachment?.fileUrl) === fileUrl
        || (file?.id && cleanText(attachment?.fileUrl).includes(`/document/d/${file.id}/`))
    ));
    if (alreadyAttached) return { attachments: current, added: false };

    return {
        attachments: [...current, {
            fileUrl,
            title: cleanText(file?.name) || 'Notas do evento',
            mimeType: cleanText(file?.mimeType) || NOTE_DOC_MIME_TYPE
        }],
        added: true
    };
}

function escapeDriveQueryValue(value) {
    return String(value ?? '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function isMissingDriveFile(error) {
    return Number(error?.code || error?.response?.status) === 404;
}

const SAFE_GOOGLE_ERROR_REASONS = Object.freeze({
    storageQuotaExceeded: 'storage_quota_exceeded',
    insufficientFilePermissions: 'permission_denied',
    insufficientPermissions: 'permission_denied',
    forbidden: 'permission_denied',
    PERMISSION_DENIED: 'permission_denied',
    fileNotFound: 'file_not_found',
    notFound: 'not_found',
    NOT_FOUND: 'not_found',
    rateLimitExceeded: 'rate_limited',
    userRateLimitExceeded: 'rate_limited',
    quotaExceeded: 'quota_exceeded',
    dailyLimitExceeded: 'quota_exceeded',
    accessNotConfigured: 'api_not_enabled',
    serviceDisabled: 'api_not_enabled',
    domainPolicy: 'domain_policy',
    cannotShareAcrossDomains: 'domain_policy',
    teamDriveFileLimitExceeded: 'shared_drive_limit_exceeded',
    backendError: 'temporary_google_error',
    internalError: 'temporary_google_error',
    INTERNAL: 'temporary_google_error'
});

function getSafeGoogleErrorReason(error) {
    const candidates = [
        error?.response?.data?.error?.errors?.[0]?.reason,
        error?.response?.data?.errors?.[0]?.reason,
        error?.errors?.[0]?.reason,
        error?.response?.data?.error?.status
    ];
    for (const candidate of candidates) {
        if (typeof candidate !== 'string') continue;
        const key = candidate.trim();
        if (Object.prototype.hasOwnProperty.call(SAFE_GOOGLE_ERROR_REASONS, key)) {
            return SAFE_GOOGLE_ERROR_REASONS[key];
        }
    }
    return 'google_api_error';
}

function roleCanRead(role) {
    return new Set(['reader', 'commenter', 'writer', 'fileOrganizer', 'organizer', 'owner']).has(role);
}

function isTrue(value) {
    return value === true || String(value ?? '').trim().toLowerCase() === 'true';
}

function createCalendarContactNoteService({
    auth,
    getAuth,
    calendar,
    drive,
    docs,
    folderId,
    noteWebhookUrl = '',
    noteWebhookSecret = '',
    postNoteWebhook = null,
    getAllowedReaderEmails = null,
    listRegistrationEvents,
    saveNoteReference,
    now = () => new Date().toISOString()
}) {
    const getAuthClient = () => (typeof getAuth === 'function' ? getAuth() : auth);
    const webhookUrl = cleanText(noteWebhookUrl);

    async function getFilteredReaderEmails() {
        if (typeof getAllowedReaderEmails !== 'function') return [];
        try {
            const raw = await getAllowedReaderEmails();
            const list = Array.isArray(raw) ? raw : [];
            const allowed = new Set();
            for (const entry of list) {
                const email = cleanText(entry).toLowerCase();
                const atIndex = email.lastIndexOf('@');
                if (atIndex <= 0) continue;
                const domain = email.slice(atIndex + 1);
                if (NOTE_DOMAINS.includes(domain)) allowed.add(email);
            }
            return [...allowed];
        } catch {
            return [];
        }
    }

    async function findExistingFile(registrationId, authClient) {
        const storedFileId = cleanText(registrationId && registrationId.calendarContactNote?.driveFileId);
        if (storedFileId) {
            try {
                const existing = await drive.files.get({
                    auth: authClient,
                    fileId: storedFileId,
                    fields: 'id,name,mimeType,webViewLink,parents,appProperties,trashed',
                    supportsAllDrives: true
                });
                if (existing.data?.id && existing.data.trashed !== true) return existing.data;
            } catch (error) {
                if (!isMissingDriveFile(error)) throw error;
            }
        }

        const escapedFolderId = escapeDriveQueryValue(folderId);
        const escapedRegistrationId = escapeDriveQueryValue(registrationId.id);
        const response = await drive.files.list({
            auth: authClient,
            q: [
                `'${escapedFolderId}' in parents`,
                'trashed = false',
                `appProperties has { key='dac_registration_id' and value='${escapedRegistrationId}' }`,
                `appProperties has { key='dac_note_type' and value='${NOTE_TYPE_PROPERTY}' }`
            ].join(' and '),
            pageSize: 10,
            spaces: 'drive',
            fields: 'files(id,name,mimeType,webViewLink,parents,appProperties)',
            supportsAllDrives: true,
            includeItemsFromAllDrives: true
        });
        return (response.data?.files || [])[0] || null;
    }

    async function createFile(registration, title, authClient) {
        const response = await drive.files.create({
            auth: authClient,
            requestBody: {
                name: title,
                mimeType: NOTE_DOC_MIME_TYPE,
                parents: [folderId],
                appProperties: {
                    dac_registration_id: String(registration.id),
                    dac_note_type: NOTE_TYPE_PROPERTY
                }
            },
            fields: 'id,name,mimeType,webViewLink,parents,appProperties',
            supportsAllDrives: true
        });
        const file = response.data;
        if (!file?.id) throw new Error('O Google Drive não retornou o ID da nota criada.');
        return file;
    }

    async function replaceDocumentText(documentId, text, authClient) {
        const response = await docs.documents.get({ auth: authClient, documentId });
        const bodyContent = response.data?.body?.content || [];
        const endIndex = bodyContent.reduce(
            (maximum, item) => Math.max(maximum, Number(item?.endIndex) || 1),
            2
        );
        const requests = [];
        if (endIndex > 2) {
            requests.push({
                deleteContentRange: {
                    range: { startIndex: 1, endIndex: endIndex - 1 }
                }
            });
        }
        requests.push({ insertText: { location: { index: 1 }, text } });
        await docs.documents.batchUpdate({
            auth: authClient,
            documentId,
            requestBody: { requests }
        });
    }

    async function ensureDomainReadAccess(fileId, authClient) {
        const response = await drive.permissions.list({
            auth: authClient,
            fileId,
            fields: 'permissions(id,type,domain,role)',
            supportsAllDrives: true
        });
        const permissions = response.data?.permissions || [];

        for (const domain of NOTE_DOMAINS) {
            const existing = permissions.find(permission => (
                permission?.type === 'domain'
                && String(permission.domain || '').toLowerCase() === domain
                && roleCanRead(permission.role)
            ));
            if (existing) continue;

            try {
                await drive.permissions.create({
                    auth: authClient,
                    fileId,
                    requestBody: {
                        type: 'domain',
                        domain,
                        role: 'reader',
                        allowFileDiscovery: false
                    },
                    fields: 'id,type,domain,role',
                    supportsAllDrives: true
                });
            } catch (error) {
                console.warn(`⚠️ [Calendar] Não foi possível compartilhar a nota com o domínio ${domain}: ${getSafeGoogleErrorReason(error)}`);
            }
        }
    }

    async function attachToEvent(event, file, authClient) {
        const current = await calendar.events.get({
            auth: authClient,
            calendarId: event.calendarId,
            eventId: event.id
        });
        const { attachments, added } = mergeCalendarAttachment(current.data?.attachments, file);
        if (!added) return false;

        await calendar.events.patch({
            auth: authClient,
            calendarId: event.calendarId,
            eventId: event.id,
            supportsAttachments: true,
            resource: { attachments }
        });
        return true;
    }

    async function syncDocumentViaWebhook(registration, title, text) {
        const readerEmails = await getFilteredReaderEmails();
        const payload = {
            ...(cleanText(noteWebhookSecret) ? { secret: cleanText(noteWebhookSecret) } : {}),
            registrationId: String(registration.id),
            driveFileId: cleanText(registration?.calendarContactNote?.driveFileId) || null,
            folderId: cleanText(folderId) || null,
            title,
            text,
            domains: NOTE_DOMAINS,
            readerEmails
        };
        let data;
        if (typeof postNoteWebhook === 'function') {
            data = await postNoteWebhook(webhookUrl, payload);
        } else {
            const response = await fetch(webhookUrl, {
                method: 'POST',
                redirect: 'follow',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            data = await response.json().catch(() => null);
            if (!response.ok) {
                const err = new Error(data?.error || `Webhook HTTP ${response.status}`);
                err.code = response.status;
                throw err;
            }
        }
        if (!data || data.success === false || !cleanText(data.id)) {
            const err = new Error(data?.error || 'O Apps Script não retornou o ID do documento.');
            if (Number.isFinite(Number(data?.status))) err.code = Number(data.status);
            throw err;
        }
        return {
            id: cleanText(data.id),
            name: cleanText(data.name) || title,
            mimeType: cleanText(data.mimeType) || NOTE_DOC_MIME_TYPE,
            webViewLink: cleanText(data.webViewLink)
                || `https://docs.google.com/document/d/${encodeURIComponent(cleanText(data.id))}/edit`
        };
    }

    async function sync(registration) {
        if (!folderId && !webhookUrl) return { status: 'not_configured', attached: 0 };
        if (!registration?.id || !isTrue(registration.termoAssinado)) {
            return { status: 'not_applicable', attached: 0 };
        }
        const authClient = getAuthClient();
        if (!authClient) return { status: 'auth_unavailable', attached: 0 };

        const text = buildCalendarContactNoteText(registration);
        if (!text) {
            const termData = registration.termoDados || {};
            const missingFields = [];
            if (!cleanText(registration.evento || termData.nomeEvento)) missingFields.push('evento');
            if (!cleanText(termData.nomeCompleto || registration.nome)) missingFields.push('nome');
            if (!cleanText(termData.email || registration.email)) missingFields.push('email');
            if (!cleanText(termData.telefone || registration.telefone)) missingFields.push('telefone');
            try {
                await saveNoteReference?.(registration.id, {
                    ...(registration.calendarContactNote || {}),
                    status: 'incomplete_contact',
                    missingFields,
                    updatedAt: now()
                });
            } catch {}
            return { status: 'incomplete_contact', attached: 0, missingFields };
        }

        let attached = 0;
        let file = null;
        let failedStep = 'calendar_event_lookup';
        try {
            const events = (await listRegistrationEvents(registration))
                .filter(event => event?.id && isOfficialEventSummary(event.summary));
            if (!events.length) return { status: 'event_not_found', attached: 0 };

            const eventName = cleanText(registration.evento || registration.termoDados?.nomeEvento);
            const title = `Notas - Evento: ${eventName}`.slice(0, 180);
            let noteFile;
            if (webhookUrl) {
                failedStep = 'webhook_document';
                file = await syncDocumentViaWebhook(registration, title, text);
                noteFile = file;
                failedStep = 'save_pending_metadata';
                await saveNoteReference?.(registration.id, {
                    driveFileId: file.id,
                    title: cleanText(file.name) || title,
                    status: 'pending',
                    updatedAt: now()
                });
            } else {
                failedStep = 'find_document';
                file = await findExistingFile(registration, authClient);
                if (!file) {
                    failedStep = 'create_document';
                    file = await createFile(registration, title, authClient);
                }
                const fileUrl = cleanText(file.webViewLink)
                    || `https://docs.google.com/document/d/${encodeURIComponent(file.id)}/edit`;
                noteFile = { ...file, webViewLink: fileUrl };

                failedStep = 'save_pending_metadata';
                await saveNoteReference?.(registration.id, {
                    driveFileId: file.id,
                    title: cleanText(file.name) || title,
                    status: 'pending',
                    updatedAt: now()
                });

                failedStep = 'write_document';
                await replaceDocumentText(file.id, text, authClient);
                failedStep = 'share_domains';
                await ensureDomainReadAccess(file.id, authClient);
            }

            for (const event of events) {
                failedStep = 'attach_calendar_event';
                if (await attachToEvent(event, noteFile, authClient)) attached++;
            }

            failedStep = 'save_attached_metadata';
            const saved = await saveNoteReference?.(registration.id, {
                driveFileId: file.id,
                title: cleanText(file.name) || title,
                status: 'attached',
                updatedAt: now(),
                attachedEventIds: events.map(event => String(event.id))
            });
            return {
                status: saved === false ? 'attached_metadata_not_saved' : 'attached',
                attached,
                eventCount: events.length
            };
        } catch (error) {
            const status = attached > 0 ? 'partially_attached' : 'error';
            const rawErrorCode = error?.response?.status ?? error?.code;
            const parsedErrorCode = Number(rawErrorCode);
            const errorCode = Number.isFinite(parsedErrorCode) ? parsedErrorCode : null;
            const errorReason = getSafeGoogleErrorReason(error);
            try {
                await saveNoteReference?.(registration.id, {
                    ...(file?.id ? { driveFileId: file.id } : {}),
                    ...(file?.name ? { title: cleanText(file.name) } : {}),
                    status,
                    failedStep,
                    errorCode,
                    errorReason,
                    updatedAt: now()
                });
            } catch {}
            return { status, attached, failedStep, errorCode, errorReason };
        }
    }

    return { sync };
}

module.exports = {
    NOTE_DOC_MIME_TYPE,
    NOTE_DOMAINS,
    buildCalendarContactNoteText,
    isOfficialEventSummary,
    mergeCalendarAttachment,
    escapeDriveQueryValue,
    createCalendarContactNoteService
};
