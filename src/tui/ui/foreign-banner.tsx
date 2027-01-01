import { Surface } from './surface';
import { useTokens } from './tokens/tokens-provider';

export function ForeignBanner({ text, hint }: { text: string; hint?: string }) {
  const muted = useTokens()?.textMuted ?? 'gray';
  return (
    <Surface tone="panel" padX={1} padY={1}>
      <text fg={muted}>{text}</text>
      {hint ? <text fg={muted}>{hint}</text> : null}
    </Surface>
  );
}
