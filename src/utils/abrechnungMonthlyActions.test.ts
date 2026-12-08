/**
 * The monthly Abrechnung's two actions, held as source assertions: the page is
 * too large to mount, and the rules below are the ones a later edit loses
 * without anything failing on screen.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const page = readFileSync(join(__dirname, '..', 'pages', 'AbrechnungPage.tsx'), 'utf8');

function between(source: string, open: string, close: string): string {
  const start = source.indexOf(open);
  if (start === -1) throw new Error(`anchor not found: ${open}`);
  const end = source.indexOf(close, start + open.length);
  if (end === -1) throw new Error(`closing anchor not found after ${open}: ${close}`);
  return source.slice(start, end + close.length);
}

describe('the month mail sends the figures the monthly modal shows', () => {
  it('builds them with the one function the modal calls', () => {
    const modal = between(page, 'const handleMonthlyRowClick', '\n  };');
    const send = between(page, 'const confirmMonthSend', '\n  };');
    expect(modal).toContain('buildMonthDetail(item)');
    expect(send).toContain('buildMonthDetail(row)');
    expect(send).toContain('figuresOf(detail)');
    expect(send).toContain("imageBase64: ''");
  });

  it('computes no figure of its own and writes no delivery row', () => {
    const send = between(page, 'const confirmMonthSend', '\n  };');
    expect(send).not.toContain('getBusinessMonthRange');
    expect(send).not.toContain("from('abrechnung_deliveries')");
    expect(page).not.toContain("from('abrechnung_deliveries')");
  });
});

describe('the monthly handover', () => {
  const save = between(page, 'const saveMonthHandover', '\n  };');

  it('is one bulk upsert over every week, from the allocation', () => {
    expect(save).toContain('allocateMonthlyHandover(handoverMonth.weeks, cents)');
    expect(save.match(/\.upsert\(/g)).toHaveLength(1);
    expect(save).toContain('split.map(');
    expect(save).toContain("'abrechnung_handovers'");
  });

  it('warns about replacing weekly amounts only under the predicate', () => {
    expect(page).toContain(
      "{hasWeeklyHandoverAmount(handoverMonth.weeks) && (\n                <p className=\"text-xs text-fg-muted\">{t('abr.handover.replacesWeekly')}</p>",
    );
  });

  it('is not drawn while a load failed', () => {
    const button = between(page, 'const monthHandoverButton', '\n  };');
    expect(button).toContain('loadFailed ||');
  });

  it('reads the weekly rows with the month and clears them first', () => {
    const load = between(page, 'const loadMonthlyData', '\n  };');
    expect(load.indexOf('setWeeklyData([])')).toBeGreaterThan(-1);
    expect(load.indexOf('setWeeklyData([])')).toBeLessThan(load.indexOf("get_monthly_abrechnung"));
    expect(load).toContain("rpc('get_weekly_abrechnung'");
    expect(load).toContain('if (weeksError) throw weeksError');
  });
});
