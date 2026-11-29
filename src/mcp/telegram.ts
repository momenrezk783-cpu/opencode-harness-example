/**
 * 🤖 Telegram Service for Mizan Voice Agent
 * 
 * Full Telegram integration with:
 * - WhatsApp-style messaging
 * - Voice messages (15-60s)
 * - Webhook setup
 * - Message callbacks
 */

import type { TelegramConfig, TelegramMessage } from './telegram-config';

export interface TelegramServiceOptions {
  botToken: string;
  webhookVerifyToken: string;
  environment?: 'development' | 'production';
}

export class TelegramService {
  private apiUrl = 'https://api.telegram.org/bot';
  private config: TelegramConfig;
  private webhookCallbacks = new Map<string, (message: TelegramMessage) => void>();

  constructor(options: TelegramServiceOptions) {
    this.config = {
      environment: 'production',
      ...options
    };
  }

  async setupWebhook(workerUrl: string): Promise<{ success: boolean; webhookUrl: string }> {
    const webhookUrl = `${workerUrl}/webhook/telegram`;
    
    const response = await fetch(`${this.apiUrl}${this.config.botToken}/setWebhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: webhookUrl,
        allowed_updates: ['message', 'edited_message', 'invoice'],
        drop_pending_updates: false
      })
    });

    const data = await response.json();

    return {
      success: data.ok,
      webhookUrl: webhookUrl
    };
  }

  async sendMessage(chatId: string, text: string, options?: {
    parseMode?: 'HTML' | 'Markdown';
    replyMarkup?: any;
  }): Promise<{ success: boolean; messageId: number }> {
    const message = text.slice(0, 4096);

    const response = await fetch(`${this.apiUrl}${this.config.botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: message,
        parse_mode: options?.parseMode,
        disable_web_page_preview: true,
        reply_markup: options?.replyMarkup
      })
    });

    const data = await response.json();
    
    return {
      success: data.ok,
      messageId: data.result?.message_id
    };
  }
}