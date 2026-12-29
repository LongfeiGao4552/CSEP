import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useSyncExternalStore, type ReactNode } from 'react'
import { AutoPlanningController } from './auto-planning-controller'
import type { ArrangementDraft } from '../../shared/types'
import { useOperationFeedback } from '../../components/feedback/use-operation-feedback'

const Context = createContext<AutoPlanningController | null>(null)
export function usePlanningController(): AutoPlanningController | null { return useContext(Context) }
export function usePlanningCancellation(draft?: Pick<ArrangementDraft, 'id' | 'status' | 'lastPlanning'> | null) {
  const controller = usePlanningController()
  const id = draft?.id
  const planningId = draft?.status === 'planning' ? draft.lastPlanning?.planningId : undefined
  const cancelling = useSyncExternalStore(
    useCallback(listener => controller && id && planningId ? controller.subscribeRecord(id, listener) : () => {}, [controller, id, planningId]),
    useCallback(() => controller && id && planningId ? controller.getCancellation(id, planningId) : null, [controller, id, planningId]),
    () => null,
  )
  return {
    cancellable: Boolean(controller && id && planningId),
    cancelling,
    cancel: () => controller && id && planningId ? controller.cancel(id, planningId) : undefined,
  }
}
export function usePlanningSession(owner: ArrangementDraft['owner']): AutoPlanningController {
  const { memberId, enterpriseId } = owner
  const { capture } = useOperationFeedback(JSON.stringify([memberId, enterpriseId]))
  const controller = useMemo(() => new AutoPlanningController({ memberId, enterpriseId }, window.electronAPI,
    (error, operation) => capture().fail(error, operation)), [memberId, enterpriseId, capture])
  useLayoutEffect(() => {
    if (typeof window.electronAPI.listPlanningRecords !== 'function') return
    return controller.attach()
  }, [controller])
  return controller
}
export function PlanningScope({ controller, children }: { controller?: AutoPlanningController; children: ReactNode }) {
  return <Context.Provider value={controller ?? null}>{children}</Context.Provider>
}
