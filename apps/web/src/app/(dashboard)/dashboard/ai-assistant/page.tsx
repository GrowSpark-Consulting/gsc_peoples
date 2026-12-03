import type { Metadata } from 'next';
import { AiAssistantPage } from '@/modules/ai/ai-assistant-page';

export const metadata: Metadata = { title: 'AI Assistant - GSC Peoples' };

export default function Page() {
  return <AiAssistantPage />;
}
