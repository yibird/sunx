import { createApp, createLogger, defineModule, Injectable } from "@sunxjs/core";
import { EmailModule, escapeHtml, Mailer, MemoryEmailTransport } from "@sunxjs/email";

interface WelcomeTemplateData {
  readonly name: string;
  readonly verifyUrl: string;
}

@Injectable(Mailer)
class NotificationService {
  constructor(private readonly mailer: Mailer) {}

  async sendWelcome(to: string, data: WelcomeTemplateData) {
    return this.mailer.sendTemplate("welcome", data, {
      to,
      tags: [{ name: "category", value: "onboarding" }],
    });
  }

  async sendMonthlyDigest(recipients: readonly string[]) {
    return this.mailer.sendBatch(
      recipients.map((to) => ({
        to,
        subject: "Sunx 月度产品动态",
        text: "本月新增 @sunxjs/email 零依赖邮件基础设施。",
        attachments: [
          {
            filename: "changelog.txt",
            content: "v0.1.0 - Added @sunxjs/email\n",
          },
        ],
      })),
    );
  }
}

const memoryTransport = new MemoryEmailTransport();

const emailModule = EmailModule.forRoot({
  transport: memoryTransport,
  from: { name: "Sunx 团队", address: "no-reply@example.com" },
  replyTo: "support@example.com",
  headers: { "X-App-Name": "sunx-example" },
  templates: {
    welcome: (data: WelcomeTemplateData) => ({
      subject: `欢迎加入，${data.name}`,
      text: `你好 ${data.name}，请访问 ${data.verifyUrl} 完成验证。`,
      html: `<h1>欢迎，${escapeHtml(data.name)}</h1><p><a href="${escapeHtml(data.verifyUrl)}">点击完成验证</a></p>`,
    }),
  },
  observer: {
    onOperation(obs) {
      console.log(
        `[observer] ${obs.operation} transport=${obs.transport} outcome=${obs.outcome} recipients=${obs.recipientCount ?? 0} (${obs.durationMs.toFixed(2)}ms)`,
      );
    },
  },
});

const notificationModule = defineModule({
  name: "Notifications",
  imports: [emailModule],
  providers: [NotificationService],
  exports: [NotificationService],
});

const app = createApp(
  { name: "EmailExample", imports: [notificationModule, emailModule] },
  { logger: createLogger({ level: "info" }) },
);

try {
  await app.init();
  await app.start();

  const mailer = app.get(Mailer);
  const notifications = app.get(NotificationService);

  await mailer.verify();

  // 1. 发送模板邮件（自动对用户输入执行 HTML 转义）
  const welcomeResult = await notifications.sendWelcome("ada@example.com", {
    name: "Ada <Admin>",
    verifyUrl: "https://example.com/verify?token=abc123",
  });
  console.log("welcome sent:", welcomeResult);

  // 2. 批量发送带附件邮件
  const batchResults = await notifications.sendMonthlyDigest([
    "alice@example.com",
    "bob@example.com",
  ]);
  console.log(
    "batch sent ids:",
    batchResults.map((item) => item.id),
  );

  // 3. 查看内存发件箱快照
  console.log("outbox total:", memoryTransport.size);
  console.log("last subject:", memoryTransport.last()?.message.subject);
} finally {
  try {
    await app.stop();
  } catch {
    // 若启动失败则跳过 stop
  }
  await app.close();
}
