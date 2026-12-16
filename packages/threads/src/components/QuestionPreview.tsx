import { CircleIcon, SquareIcon } from "lucide-react"
import type { QuestionRequest } from "@/shared/operator-request"

/** The native tool payload, read-only until XT supplies a verified answer adapter. */
export function QuestionPreview({ request }: { request: QuestionRequest }) {
  return (
    <div data-testid="question-preview" className="flex min-w-0 flex-col gap-3 text-xs">
      {request.questions.map((question, index) => {
        const Choice = question.multiSelect ? SquareIcon : CircleIcon
        return (
          <section key={index} aria-label={question.header || `Question ${index + 1}`} className="flex min-w-0 flex-col gap-1.5">
            <div className="flex flex-wrap items-baseline justify-between gap-1">
              <span className="font-medium text-ink-muted">{question.header || `Question ${index + 1}`}</span>
              <span className="text-2xs text-ink-muted">{question.multiSelect ? "Multiple choices" : "Single choice"}</span>
            </div>
            <p className="text-sm font-medium wrap-break-word text-ink">{question.question}</p>
            <ul className="flex min-w-0 flex-col gap-1">
              {question.options.map((option, i) => (
                <li key={i} className="flex items-start gap-2 rounded-md bg-control/50 px-2 py-1.5">
                  <Choice aria-hidden className="mt-0.5 size-3 shrink-0 text-ink-muted" />
                  <div className="min-w-0">
                    <div className="font-medium wrap-break-word text-ink">{option.label}</div>
                    {option.description ? <div className="mt-0.5 wrap-break-word text-ink-muted">{option.description}</div> : null}
                  </div>
                </li>
              ))}
            </ul>
          </section>
        )
      })}
    </div>
  )
}
