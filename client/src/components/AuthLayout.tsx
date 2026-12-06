import type { ReactNode } from "react";
import { ReceiptText, Snowflake, Utensils } from "lucide-react";
import { ThemeToggle } from "@/components/ThemeToggle";
import dinner from "@/assets/shared-dinner.webp";
import dinnerMobile from "@/assets/shared-dinner-mobile.webp";
import "./auth-layout.css";

export function AuthLayout({ children }: { children: ReactNode }) {
  return (
    <div className="auth-shell" data-testid="auth-page">
      <header className="auth-masthead">
        <div className="auth-wordmark">
          <span className="auth-mark"><ReceiptText aria-hidden="true" /></span>
          CheddaSplit
        </div>
        <ThemeToggle />
      </header>
      <main className="auth-spread">
        <section className="auth-copy" aria-labelledby="auth-title">{children}</section>
        <figure className="auth-dinner">
          <picture>
            <source media="(max-width: 760px)" srcSet={dinnerMobile} />
            <img src={dinner} alt="" width="950" height="1187" decoding="async" />
          </picture>
          <figcaption className="auth-receipt">
            <span className="auth-receipt-label">
              <Utensils className="auth-everyday-icon" aria-hidden="true" />
              <Snowflake className="auth-holiday-icon" aria-hidden="true" />
              Example split
            </span>
            <span className="auth-receipt-title">Pizza night</span>
            <span className="auth-receipt-total">$60.00 · 3 friends</span>
            <span className="auth-receipt-share"><span>Each pays</span><strong>$20.00</strong></span>
          </figcaption>
        </figure>
      </main>
    </div>
  );
}

export function AuthHeading({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <header className="auth-intro">
      <h1 id="auth-title" tabIndex={-1}>{title}</h1>
      {children && <p>{children}</p>}
    </header>
  );
}
