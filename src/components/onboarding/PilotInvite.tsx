import React, { useState } from 'react';
import { ArrowRight, Eye, EyeOff, Loader2 } from 'lucide-react';
import { OpenHelpLogoMark } from '../OpenHelpLogoMark';

export function PilotInvite({ onFinish }: { onFinish: (connected: boolean) => void }) {
  const [invite, setInvite] = useState('');
  const [visible, setVisible] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  async function activate(e: React.FormEvent) {
    e.preventDefault();
    if (pending || !invite.trim()) return;
    setPending(true);
    setError('');
    try {
      const result = await window.electronAPI.setOpenHelpApiKey(invite.trim());
      if (!result.success) {
        setError(result.error || 'Could not verify your invite. Try again.');
        return;
      }
      setInvite('');
      onFinish(true);
    } catch {
      setError('Could not activate OpenHelp. Try again.');
    } finally {
      setPending(false);
    }
  }

  return (
    <main className="relative h-full w-full overflow-y-auto bg-bg-main text-text-primary rounded-xl">
      <div className="h-9 w-full" style={{ WebkitAppRegion: 'drag' } as React.CSSProperties} />
      <div className="mx-auto min-h-[calc(100%-36px)] flex flex-col justify-center max-w-[416px] px-6 pb-9">
        <OpenHelpLogoMark size={58} className="mb-5" />
        <h1 className="text-2xl font-semibold">Welcome to OpenHelp</h1>
        <p className="mt-2 text-sm text-text-secondary">Connect your invite to openhelp.vibefail.wtf.</p>
        <form onSubmit={activate} className="mt-6">
          <label className="text-xs font-medium" htmlFor="pilot-invite">Invite key</label>
          <div className="relative mt-1.5">
            <input id="pilot-invite" type={visible ? 'text' : 'password'} autoComplete="off"
              autoFocus spellCheck={false} maxLength={96} disabled={pending} value={invite}
              onChange={e => { setInvite(e.target.value); setError(''); }}
              aria-invalid={!!error} placeholder="openhelp_sk_..."
              className="w-full h-11 rounded-lg border border-border-subtle bg-bg-input pl-3 pr-11 text-sm focus:outline-none focus:ring-2 focus:ring-teal-500" />
            <button type="button" className="absolute inset-y-0 right-0 px-3 text-text-secondary"
              onClick={() => setVisible(!visible)} aria-label={visible ? 'Hide key' : 'Show key'}
              title={visible ? 'Hide key' : 'Show key'}>
              {visible ? <EyeOff size={17} /> : <Eye size={17} />}
            </button>
          </div>
          {error && <p className="mt-2 text-xs text-red-500" role="alert">{error}</p>}
          <p className="mt-3 text-xs leading-relaxed text-text-secondary">
            Chat and shared screenshots go to Anthropic or OpenAI. Live audio goes to ElevenLabs.
            Only use OpenHelp with permission.
          </p>
          <button type="submit" disabled={pending || !invite.trim()}
            className="mt-5 w-full flex items-center justify-center gap-2 h-11 text-sm font-semibold rounded-lg bg-[#57efca] text-[#102e36] hover:bg-[#72f8d8] disabled:opacity-50">
            {pending ? <>Verifying invite <Loader2 className="animate-spin" size={17} /></>
              : <>Activate OpenHelp <ArrowRight size={17} /></>}
          </button>
        </form>
        <button type="button" disabled={pending} onClick={() => onFinish(false)}
          className="mt-3 py-2 text-sm text-text-secondary hover:text-text-primary">Continue without an invite</button>
      </div>
    </main>
  );
}
