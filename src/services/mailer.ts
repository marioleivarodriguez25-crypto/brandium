/**
 * Envío de correo transaccional (S3): verificación de correo y recuperación de
 * contraseña. Nunca se envían contraseñas por correo, solo enlaces con token de un
 * solo uso (en la base vive su hash).
 *
 * Proveedores reales por HTTP (sin SDK): Resend y Postmark. La selección y las claves
 * llegan por variables de entorno (ver `mailerFromEnv` y docs/AUTH.md):
 *   MAIL_PROVIDER=resend|postmark|dev   MAIL_FROM="Brandium <hola@tu-dominio.es>"
 *   RESEND_API_KEY=…  |  POSTMARK_SERVER_TOKEN=…   APP_BASE_URL=https://…
 *
 * `dev` (DevLogMailer) escribe el correo en el log para desarrollo local y SOLO puede
 * activarse fuera de producción. En producción sin proveedor configurado, el envío
 * falla de forma explícita y registrada, sin filtrar el token en los logs.
 */

export interface MailAttachment {
  filename: string;
  /** Contenido en base64. */
  contentBase64: string;
  contentType: string;
}

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
  attachments?: MailAttachment[];
}

export interface MailProvider {
  /** Nombre corto del proveedor, para logs y diagnóstico (nunca incluye claves). */
  readonly name: string;
  send(message: MailMessage): Promise<void>;
}

export class MailError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MailError';
  }
}

type FetchFn = typeof fetch;

const escapeHtml = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** HTML mínimo y seguro a partir del texto plano (el enlace ya va en el texto). */
export const textToHtml = (text: string): string =>
  `<div style="font-family:Inter,system-ui,sans-serif;color:#101820;line-height:1.5">`
  + text.split(/\n{2,}/).map((p) => `<p>${escapeHtml(p).replace(
    /(https?:\/\/[^\s<]+)/g,
    '<a href="$1" style="color:#00a37e">$1</a>',
  ).replace(/\n/g, '<br>')}</p>`).join('')
  + '</div>';

/** Resend (https://resend.com/docs/api-reference/emails/send-email). */
export class ResendMailer implements MailProvider {
  readonly name = 'resend';
  private readonly apiKey: string;
  private readonly from: string;
  private readonly fetchFn: FetchFn;

  constructor(opts: { apiKey: string; from: string; fetchFn?: FetchFn }) {
    if (!opts.apiKey) throw new MailError('Falta RESEND_API_KEY para enviar correo con Resend');
    if (!opts.from) throw new MailError('Falta MAIL_FROM (remitente) para enviar correo');
    this.apiKey = opts.apiKey;
    this.from = opts.from;
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  async send(message: MailMessage): Promise<void> {
    let res: Response;
    try {
      res = await this.fetchFn('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          from: this.from,
          to: [message.to],
          subject: message.subject,
          text: message.text,
          html: message.html ?? textToHtml(message.text),
          ...(message.attachments?.length
            ? { attachments: message.attachments.map((a) => ({ filename: a.filename, content: a.contentBase64 })) }
            : {}),
        }),
      });
    } catch (err) {
      throw new MailError(`Resend: no se pudo contactar con el proveedor (${err instanceof Error ? err.message : 'error de red'})`);
    }
    if (!res.ok) {
      // No se incluye el cuerpo del mensaje (lleva el enlace con token) en el error.
      throw new MailError(`Resend rechazó el envío (HTTP ${res.status})`);
    }
  }
}

/** Postmark (https://postmarkapp.com/developer/api/email-api). */
export class PostmarkMailer implements MailProvider {
  readonly name = 'postmark';
  private readonly serverToken: string;
  private readonly from: string;
  private readonly fetchFn: FetchFn;

  constructor(opts: { serverToken: string; from: string; fetchFn?: FetchFn }) {
    if (!opts.serverToken) throw new MailError('Falta POSTMARK_SERVER_TOKEN para enviar correo con Postmark');
    if (!opts.from) throw new MailError('Falta MAIL_FROM (remitente) para enviar correo');
    this.serverToken = opts.serverToken;
    this.from = opts.from;
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  async send(message: MailMessage): Promise<void> {
    let res: Response;
    try {
      res = await this.fetchFn('https://api.postmarkapp.com/email', {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'X-Postmark-Server-Token': this.serverToken,
        },
        body: JSON.stringify({
          From: this.from,
          To: message.to,
          Subject: message.subject,
          TextBody: message.text,
          HtmlBody: message.html ?? textToHtml(message.text),
          MessageStream: 'outbound',
          ...(message.attachments?.length
            ? { Attachments: message.attachments.map((a) => ({ Name: a.filename, Content: a.contentBase64, ContentType: a.contentType })) }
            : {}),
        }),
      });
    } catch (err) {
      throw new MailError(`Postmark: no se pudo contactar con el proveedor (${err instanceof Error ? err.message : 'error de red'})`);
    }
    if (!res.ok) {
      throw new MailError(`Postmark rechazó el envío (HTTP ${res.status})`);
    }
  }
}

/**
 * Correo de DESARROLLO: escribe el mensaje completo (con su enlace) en el log para
 * poder probar el flujo en local. Solo puede construirse fuera de producción; en
 * producción lanza, para que nadie lo active por descuido y filtre tokens en logs.
 */
export class DevLogMailer implements MailProvider {
  readonly name = 'dev';
  private readonly log: (msg: string) => void;

  constructor(opts: { env?: Record<string, string | undefined>; log?: (msg: string) => void } = {}) {
    const nodeEnv = opts.env?.NODE_ENV ?? (typeof process !== 'undefined' ? process.env.NODE_ENV : undefined);
    if (nodeEnv === 'production') {
      throw new MailError('MAIL_PROVIDER=dev no está permitido en producción: configura Resend o Postmark (ver docs/AUTH.md)');
    }
    this.log = opts.log ?? ((msg) => console.log(msg));
  }

  async send(message: MailMessage): Promise<void> {
    this.log(
      `[correo de DESARROLLO — no se ha enviado nada] Para: ${message.to}\nAsunto: ${message.subject}\n${message.text}`,
    );
  }
}

/**
 * Sin proveedor: el envío falla de forma explícita y registrada. En producción es el
 * comportamiento si no se configura correo (nunca se finge que se envió, y el token
 * no aparece en ningún log).
 */
export class UnconfiguredMailer implements MailProvider {
  readonly name = 'unconfigured';
  private readonly log: (msg: string) => void;

  constructor(opts: { log?: (msg: string) => void } = {}) {
    this.log = opts.log ?? ((msg) => console.error(msg));
  }

  async send(message: MailMessage): Promise<void> {
    this.log(`[correo] Sin proveedor configurado: no se envió "${message.subject}". Configura MAIL_PROVIDER (ver docs/AUTH.md).`);
    throw new MailError('El envío de correo no está configurado en este servidor');
  }
}

export interface MailerConfig {
  mailer: MailProvider;
  /** Base pública para los enlaces de los correos (sin barra final). */
  appBaseUrl: string;
  /** Aviso de arranque si la configuración es incompleta (sin secretos). */
  notice?: string;
}

/**
 * Selección del proveedor por entorno. Fuera de producción, sin MAIL_PROVIDER se usa
 * el correo de desarrollo (log) para poder probar el flujo; en producción, sin
 * proveedor el envío falla explícitamente (ver UnconfiguredMailer).
 */
export function mailerFromEnv(env: Record<string, string | undefined>): MailerConfig {
  const appBaseUrl = (env.APP_BASE_URL ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');
  const provider = env.MAIL_PROVIDER?.trim().toLowerCase();
  const from = env.MAIL_FROM?.trim() ?? '';
  const production = env.NODE_ENV === 'production';

  if (provider === 'resend') {
    return { mailer: new ResendMailer({ apiKey: env.RESEND_API_KEY ?? '', from }), appBaseUrl };
  }
  if (provider === 'postmark') {
    return { mailer: new PostmarkMailer({ serverToken: env.POSTMARK_SERVER_TOKEN ?? '', from }), appBaseUrl };
  }
  if (provider === 'dev') {
    // DevLogMailer lanza si NODE_ENV=production.
    return { mailer: new DevLogMailer({ env }), appBaseUrl, notice: 'Correo en modo desarrollo: los mensajes se escriben en el log, no se envían.' };
  }
  if (provider) {
    throw new MailError(`MAIL_PROVIDER="${provider}" no es válido (usa "resend", "postmark" o "dev" fuera de producción)`);
  }
  if (production) {
    return {
      mailer: new UnconfiguredMailer(),
      appBaseUrl,
      notice: 'AVISO: sin proveedor de correo (MAIL_PROVIDER). El registro con verificación y la recuperación de contraseña no podrán enviar correos.',
    };
  }
  return {
    mailer: new DevLogMailer({ env }),
    appBaseUrl,
    notice: 'Correo en modo desarrollo: los mensajes se escriben en el log, no se envían. Configura MAIL_PROVIDER para enviar de verdad.',
  };
}
