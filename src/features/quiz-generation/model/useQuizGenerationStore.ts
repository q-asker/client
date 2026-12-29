import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type { AxiosError } from 'axios';
import axiosInstance from '#shared/api';
import CustomToast from '#shared/toast';
import Timer from '#shared/lib/timer';
import { trackMakeQuizEvents } from '#shared/lib/analytics';
import { createExpiringStorage } from '#shared/lib/expiringStorage';
import { authService } from '#entities/auth';

/** Safari 15.4 미만은 crypto.randomUUID 미지원 */
export function generateUUID(): string {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // variant 1
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0'));
  return `${hex.slice(0, 4).join('')}-${hex.slice(4, 6).join('')}-${hex.slice(6, 8).join('')}-${hex.slice(8, 10).join('')}-${hex.slice(10).join('')}`;
}

// ── 타입 정의 ──

export interface QuizSelection {
  id: string;
  content: string;
  correct?: boolean;
}

export type QuizType = 'BLANK' | 'MULTIPLE' | 'OX' | 'ESSAY' | 'REAL_BLANK';

/** 서술형 채점 요소별 점수 */
export interface ElementScore {
  element: string;
  maxPoints: number;
  earnedPoints: number;
  level: string;
  feedback: string;
}

/** 서술형 AI 채점 결과 */
export interface GradeResult {
  elementScores: ElementScore[];
  totalScore: number;
  maxScore: number;
  overallFeedback: string;
}

export interface Quiz {
  number: number;
  title: string;
  type?: QuizType;
  selections: QuizSelection[];
  userAnswer?: string | null;
  inReview?: boolean;
  appliedInstruction?: string | null;
  modelAnswer?: string | null;
  gradeResult?: GradeResult | null;
}

export interface FileInfo {
  name: string;
  size: number;
  extension: string;
}

interface ProblemSetInfo {
  problemSetId: string;
  totalCount?: number;
  isStreaming?: boolean;
}

interface GenerateQuestionsParams {
  t: (key: string) => string;
  currentLanguage: string;
  uploadedUrl: string | null;
  fileName: string;
  questionType: string;
  questionCount: number;
  selectedPages: number[];
  language?: 'KO' | 'EN';
  customInstruction?: string;
  /** 생성 완료 콜백(선택). 이어풀기는 여기서 새 세트 풀이로 자동 진입한다. 미전달 시 기존 동작 유지. */
  onSuccess?: () => void;
}

interface StartGenerationParams {
  requestData: {
    uploadedUrl: string | null;
    title: string;
    quizCount: number;
    quizType: string;
    pageNumbers: number[];
    language?: string;
    customInstruction?: string;
  };
  onSuccess?: () => void;
  onError?: (error: unknown) => void;
}

interface HandleNavigateToQuizParams {
  navigate: (to: string) => void;
}

interface QuizGenerationState {
  quizzes: Quiz[];
  totalCount: number;
  isStreaming: boolean;
  isWaitingForFirstQuiz: boolean;
  problemSetId: string | null;
  showWaitMessage: boolean;
  generationElapsedTime: number;
  uploadedUrl: string | null;
  fileInfo: FileInfo | null;
  setUploadedUrl: (uploadedUrl: string | null) => void;
  setUploadedFileInfo: (fileInfo: FileInfo | null) => void;
  setProblemSetInfo: (info: ProblemSetInfo) => void;
  reset: () => void;
  resetStreamingState: () => void;
  resumeGeneration: (sessionId: string, callbacks?: GenerationCallbacks) => void;
  startGeneration: (params: StartGenerationParams) => Promise<void>;
  loadProblemSet: (problemSetId: string) => Promise<void>;
  generateQuestions: (params: GenerateQuestionsParams) => Promise<void>;
  handleNavigateToQuiz: (params: HandleNavigateToQuizParams) => void;
  resetGenerationState: () => void;
  resetGenerationForRecreate: () => void;
}

// ── 모듈 레벨 변수 ──

let generationTimer: Timer | null = null;
let waitMessageTimer: ReturnType<typeof setTimeout> | null = null;
let generationPolling: AbortController | null = null;

const POLL_INTERVAL_MS = 2000;
const POLL_REQUEST_TIMEOUT_MS = 10_000;
const MAX_POLL_FAILURES = 5;

type SetState = (
  partial:
    Partial<QuizGenerationState> | ((state: QuizGenerationState) => Partial<QuizGenerationState>),
) => void;

// ── 유틸 함수 ──

const stopGenerationPolling = (): void => {
  generationPolling?.abort();
  generationPolling = null;
};

const resetWaitingForFirstQuizState = (
  set: SetState,
  extraState: Partial<QuizGenerationState> = {},
): void => {
  if (waitMessageTimer) {
    clearTimeout(waitMessageTimer);
    waitMessageTimer = null;
  }
  if (generationTimer) {
    generationTimer.stop();
    generationTimer.reset();
    generationTimer = null;
  }
  set({
    isWaitingForFirstQuiz: false,
    showWaitMessage: false,
    generationElapsedTime: 0,
    ...extraState,
  });
};

const startGenerationTimers = (set: SetState): void => {
  if (generationTimer) {
    generationTimer.reset();
    generationTimer = null;
  }
  generationTimer = new Timer((elapsed: number) => {
    set({ generationElapsedTime: elapsed });
  });
  generationTimer.start();

  if (waitMessageTimer) {
    clearTimeout(waitMessageTimer);
    waitMessageTimer = null;
  }
  waitMessageTimer = setTimeout(() => {
    set({ showWaitMessage: true });
  }, 5000);
};

const finalizeGeneration = (set: SetState): void => {
  stopGenerationPolling();
  resetWaitingForFirstQuizState(set, { isStreaming: false });
};

interface GenerationCallbacks {
  onError?: (error: unknown) => void;
  onSuccess?: () => void;
}

/** GET /generation/{sessionId} 응답 */
interface GenerationProgress {
  problemSetId: string;
  generationStatus: 'GENERATING' | 'COMPLETED' | 'FAILED';
  errorMessage: string | null;
  quiz: Quiz[];
}

/** 진행 중인 폴링을 멈추고 새 생성 세션을 연다. 반환한 signal이 중단되면 그 세션은 더 이상 상태를 바꾸지 않는다. */
const openGenerationSession = (set: SetState): AbortSignal => {
  stopGenerationPolling();
  generationPolling = new AbortController();
  set({ quizzes: [], isStreaming: true });
  return generationPolling.signal;
};

/** 생성이 끝날 때까지 새로 만들어진 문항을 주기적으로 받아온다. 최초 생성과 재진입이 같은 경로를 쓴다. */
const pollGeneration = async (
  sessionId: string,
  signal: AbortSignal,
  set: SetState,
  { onError, onSuccess }: GenerationCallbacks = {},
): Promise<void> => {
  let lastNumber = 0;
  let failures = 0;

  while (!signal.aborted) {
    try {
      const { data } = await axiosInstance.get<GenerationProgress>(`/generation/${sessionId}`, {
        params: { after: lastNumber },
        signal,
        timeout: POLL_REQUEST_TIMEOUT_MS,
        skipErrorToast: true,
      });
      if (signal.aborted) return;
      failures = 0;

      // problemSetId는 첫 문항과 함께 알린다 — 화면이 이 값으로 "생성 중"에서 "풀기 가능"으로 넘어간다.
      if (data.quiz.length > 0) {
        lastNumber = data.quiz[data.quiz.length - 1].number;
        set((state) => ({
          problemSetId: data.problemSetId,
          quizzes: [...state.quizzes, ...data.quiz],
        }));
      }

      if (data.generationStatus === 'COMPLETED') {
        onSuccess?.();
        finalizeGeneration(set);
        return;
      }
      if (data.generationStatus === 'FAILED') {
        onError?.(data.errorMessage);
        finalizeGeneration(set);
        return;
      }
    } catch (error: unknown) {
      if (signal.aborted) return;
      failures += 1;
      const response = (error as AxiosError<{ message?: string }>).response;
      const isTransient = !response || response.status === 429 || response.status >= 500;
      if (!isTransient || failures >= MAX_POLL_FAILURES) {
        console.error('생성 진행 상황 조회 실패, 폴링 종료:', error);
        onError?.(response?.data?.message ?? '서버와의 통신에 실패했어요');
        finalizeGeneration(set);
        return;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
};

// ── Store ──

export const useQuizGenerationStore = create<QuizGenerationState>()(
  persist(
    (set) => ({
      quizzes: [],
      totalCount: 0,
      isStreaming: false,
      isWaitingForFirstQuiz: false,
      problemSetId: null,
      showWaitMessage: false,
      generationElapsedTime: 0,
      uploadedUrl: null,
      fileInfo: null,
      setUploadedUrl: (uploadedUrl: string | null) => {
        set({ uploadedUrl });
      },
      setUploadedFileInfo: (fileInfo: FileInfo | null) => {
        set({ fileInfo });
      },
      setProblemSetInfo: ({ problemSetId, totalCount, isStreaming }: ProblemSetInfo) => {
        set((state) => ({
          problemSetId: problemSetId,
          totalCount: typeof totalCount === 'number' ? totalCount : state.totalCount,
          isStreaming: typeof isStreaming === 'boolean' ? isStreaming : state.isStreaming,
        }));
      },

      reset: () => {
        stopGenerationPolling();
        if (generationTimer) {
          generationTimer.reset();
          generationTimer = null;
        }
        if (waitMessageTimer) {
          clearTimeout(waitMessageTimer);
          waitMessageTimer = null;
        }
        set({
          quizzes: [],
          totalCount: 0,
          isStreaming: false,
          isWaitingForFirstQuiz: false,
          problemSetId: null,
          showWaitMessage: false,
          generationElapsedTime: 0,
          uploadedUrl: null,
          fileInfo: null,
        });
      },

      resetStreamingState: () => {
        stopGenerationPolling();
        resetWaitingForFirstQuizState(set);
        set({
          quizzes: [],
          isStreaming: false,
        });
      },

      resumeGeneration: (sessionId: string, callbacks?: GenerationCallbacks) => {
        void pollGeneration(sessionId, openGenerationSession(set), set, callbacks);
      },

      startGeneration: async ({ requestData, onSuccess, onError }: StartGenerationParams) => {
        set({
          quizzes: [],
          totalCount: requestData.quizCount,
          problemSetId: null,
          uploadedUrl: requestData.uploadedUrl,
        });

        const sessionId = generateUUID();
        const signal = openGenerationSession(set);

        // 서버는 세트를 저장한 뒤 응답하므로, 응답을 받은 다음 폴링을 시작하면 조회할 세트가 항상 있다.
        axiosInstance
          .post(`/generation`, { ...requestData, sessionId }, { skipErrorToast: true } as Record<
            string,
            unknown
          >)
          .then(() => pollGeneration(sessionId, signal, set, { onError, onSuccess }))
          .catch((error: unknown) => {
            if (signal.aborted) return;
            finalizeGeneration(set);
            onError?.(error);
          });
      },

      loadProblemSet: async (problemSetId: string) => {
        set({ isStreaming: true, problemSetId });
      },

      generateQuestions: async ({
        t,
        currentLanguage,
        uploadedUrl,
        fileName,
        questionType,
        questionCount,
        selectedPages,
        language,
        customInstruction,
        onSuccess,
      }: GenerateQuestionsParams) => {
        if (!uploadedUrl) {
          CustomToast.error(t('파일을 먼저 업로드해주세요.'));
          return;
        }
        if (!selectedPages.length) {
          CustomToast.error(t('페이지를 선택해주세요.'));
          return;
        }

        set({ isWaitingForFirstQuiz: true });
        try {
          try {
            await authService.refresh();
          } catch {
            // 리프레시 에러 무시
          }

          startGenerationTimers(set);

          await useQuizGenerationStore.getState().startGeneration({
            requestData: {
              uploadedUrl,
              title: fileName,
              quizCount: questionCount,
              quizType: questionType,
              pageNumbers: selectedPages,
              language: language || (currentLanguage === 'en' ? 'EN' : 'KO'),
              ...(customInstruction?.trim() ? { customInstruction: customInstruction.trim() } : {}),
            },
            onSuccess: onSuccess ?? (() => {}),
            onError: (errorMessage: unknown) => {
              // 생성 요청은 skipErrorToast로 보내므로 직접 토스트 처리
              const err = errorMessage as {
                response?: { data?: { message?: string } };
                message?: string;
              };
              const message =
                err?.response?.data?.message ||
                err?.message ||
                (typeof errorMessage === 'string' ? errorMessage : null) ||
                t('알 수 없는 오류가 발생했습니다.');
              CustomToast.error(message as string);
            },
          });
        } catch {
          finalizeGeneration(set);
        }
      },

      handleNavigateToQuiz: ({ navigate }: HandleNavigateToQuizParams) => {
        const { problemSetId } = useQuizGenerationStore.getState();
        if (!problemSetId) {
          return;
        }
        trackMakeQuizEvents.navigateToQuiz(problemSetId);
        navigate(`/quiz/${problemSetId}`);
      },

      resetGenerationState: () => {
        stopGenerationPolling();
        resetWaitingForFirstQuizState(set, { problemSetId: null });
      },

      resetGenerationForRecreate: () => {
        stopGenerationPolling();
        resetWaitingForFirstQuizState(set, { problemSetId: null });
      },
    }),
    {
      name: 'make-quiz-storage',
      storage: createExpiringStorage() as never,
      partialize: (state) => ({
        totalCount: state.totalCount,
        problemSetId: state.problemSetId,
        uploadedUrl: state.uploadedUrl,
        fileInfo: state.fileInfo,
      }),
    },
  ),
);
