import type { Metadata } from 'next';
import { InsightsPage } from '@/modules/insights/insights-page';

export const metadata: Metadata = { title: 'AI Insights - GSC Peoples' };

export default function Page() {
  return <InsightsPage />;
}
