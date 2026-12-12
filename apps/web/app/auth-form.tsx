'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { ArrowRight, LoaderCircle, LockKeyhole, Mail } from 'lucide-react';

import { apiFetch } from '../lib/api';

export default function AuthForm({ mode }: { mode: 'login' | 'signup' }) {
  const router = useRouter();
  const isSignup = mode === 'signup';
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      await apiFetch(`/auth/${mode}`, {
        method: 'POST',
        body: JSON.stringify({ email, password }),
      });
      router.replace('/documents');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Authentication failed.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="auth-page">
      <div className="auth-ribbon" aria-hidden="true">
        <span>V</span>
        <i />
      </div>
      <section className="auth-panel">
        <div className="eyebrow">PRIVATE DOCUMENT WORKSPACE</div>
        <h1>{isSignup ? 'Create your library' : 'Welcome back'}</h1>
        <p className="auth-subtitle">
          {isSignup ? 'A quieter way to work with your documents.' : 'Your documents are waiting.'}
        </p>
        <form className="auth-form" onSubmit={submit}>
          <label htmlFor="email">Email</label>
          <div className="input-with-icon">
            <Mail size={17} aria-hidden="true" />
            <input
              id="email"
              type="email"
              autoComplete="email"
              required
              maxLength={320}
              value={email}
              onChange={(event) => setEmail(event.target.value)}
            />
          </div>
          <label htmlFor="password">Password</label>
          <div className="input-with-icon">
            <LockKeyhole size={17} aria-hidden="true" />
            <input
              id="password"
              type="password"
              autoComplete={isSignup ? 'new-password' : 'current-password'}
              required
              minLength={12}
              maxLength={128}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
          </div>
          {error && (
            <div className="inline-error" role="alert">
              {error}
            </div>
          )}
          <button className="button button-primary auth-submit" type="submit" disabled={busy}>
            {busy ? <LoaderCircle size={17} className="spin" /> : <ArrowRight size={17} />}
            {busy ? 'Please wait' : isSignup ? 'Create account' : 'Sign in'}
          </button>
        </form>
        <div className="auth-switch">
          {isSignup ? 'Already have an account?' : 'New to ViralLens?'}{' '}
          <Link href={isSignup ? '/login' : '/signup'}>
            {isSignup ? 'Sign in' : 'Create account'}
          </Link>
        </div>
      </section>
      <div className="auth-footnote">
        VIRALLENS <span>·</span> PRIVATE BY DESIGN
      </div>
    </main>
  );
}
