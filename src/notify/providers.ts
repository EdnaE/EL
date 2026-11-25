export interface SmsProvider {
  send(to: string, body: string): Promise<{ providerRef?: string }>;
}

export interface Mailer {
  send(to: string, subject: string, body: string): Promise<{ providerRef?: string }>;
}

/** Dev/test: prints instead of sending. Never used in production (config refuses). */
export class ConsoleSms implements SmsProvider {
  async send(to: string, body: string) {
    console.log(`[sms] to=${to} ${body}`);
    return {};
  }
}

export class ConsoleMailer implements Mailer {
  async send(to: string, subject: string, body: string) {
    console.log(`[email] to=${to} subject=${subject}\n${body}`);
    return {};
  }
}

/** Keeps messages in memory; used by tests. */
export class MemorySms implements SmsProvider {
  sent: { to: string; body: string }[] = [];
  fail = false;
  async send(to: string, body: string) {
    if (this.fail) throw new Error('sms provider down');
    this.sent.push({ to, body });
    return { providerRef: `mem-${this.sent.length}` };
  }
}

export class MemoryMailer implements Mailer {
  sent: { to: string; subject: string; body: string }[] = [];
  async send(to: string, subject: string, body: string) {
    this.sent.push({ to, subject, body });
    return { providerRef: `mem-${this.sent.length}` };
  }
}

/** Termii (Nigerian SMS provider). */
export class TermiiSms implements SmsProvider {
  constructor(
    private readonly apiKey: string,
    private readonly senderId: string,
    private readonly baseUrl = 'https://api.ng.termii.com',
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async send(to: string, body: string) {
    const res = await this.fetchImpl(`${this.baseUrl}/api/sms/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: this.apiKey, to: to.replace(/^\+/, ''), from: this.senderId, sms: body, type: 'plain', channel: 'generic' }),
    });
    const json = (await res.json().catch(() => ({}))) as { message_id?: string; message?: string };
    if (!res.ok) throw new Error(`termii send failed: ${json.message ?? res.status}`);
    return { providerRef: json.message_id };
  }
}
