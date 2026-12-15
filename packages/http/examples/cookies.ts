import { defineModule } from "@sunxjs/core";
import { Controller, Get, type HttpContext } from "@sunxjs/http";
import { serveExample } from "./_shared.ts";

// 密钥数组第 1 项用于签名，数组内所有项均可用于验签（支持零停机轮换）
const COOKIE_SECRETS = ["demo-secret-v2", "demo-secret-v1"] as const;

@Controller("/cookies")
class CookiesController {
  @Get("/login")
  login(ctx: HttpContext) {
    ctx.cookies.set("theme", "dark", { path: "/", sameSite: "lax" });
    ctx.cookies.setSigned("session", "user-42", COOKIE_SECRETS, {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
    });
    return { loggedIn: true };
  }

  @Get("/me")
  me(ctx: HttpContext) {
    return {
      session: ctx.cookies.getSigned("session", COOKIE_SECRETS) ?? null,
      all: ctx.cookies.getAll(),
    };
  }

  @Get("/logout")
  logout(ctx: HttpContext) {
    ctx.cookies.delete("session", { path: "/" });
    return { loggedOut: true };
  }
}

const feature = defineModule({
  name: "Cookies",
  providers: [CookiesController],
});

await serveExample({
  name: "Cookies",
  feature,
  controllers: [CookiesController],
});
