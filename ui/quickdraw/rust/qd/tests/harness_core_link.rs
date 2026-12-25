use harness_core::ui::{
    validate_ui_slot, ApprovalDecision, SlotId, StackDirection, UiActionTarget, UiGap, UiNode,
    UiSlotPayload, UiStatus, UiTone, UiValidationError,
};

#[test]
fn qd_links_and_validates_harness_core_ui_nodes_natively() {
    let valid_payload = UiSlotPayload {
        slot: SlotId::StatuslineLeft,
        node: UiNode::Stack {
            direction: StackDirection::Horizontal,
            gap: Some(UiGap::Tight),
            children: vec![
                UiNode::Badge {
                    label: "ready".to_owned(),
                    tone: Some(UiTone::Success),
                },
                UiNode::StatusItem {
                    label: "turn".to_owned(),
                    status: UiStatus::Active,
                    detail: None,
                },
                UiNode::Action {
                    label: "Approve".to_owned(),
                    target: UiActionTarget::ApprovalDecide {
                        approval_id: "appr-1".to_owned(),
                        decision: ApprovalDecision::AllowOnce,
                    },
                    tone: Some(UiTone::Info),
                    disabled: false,
                },
            ],
        },
        max_depth: 2,
        max_nodes: 4,
    };

    assert_eq!(validate_ui_slot(&valid_payload), Ok(()));

    let invalid_payload = UiSlotPayload {
        slot: SlotId::ApprovalCard,
        node: UiNode::Action {
            label: "Approve".to_owned(),
            target: UiActionTarget::ApprovalDecide {
                approval_id: "   ".to_owned(),
                decision: ApprovalDecision::Deny,
            },
            tone: None,
            disabled: false,
        },
        max_depth: 2,
        max_nodes: 4,
    };

    assert_eq!(
        validate_ui_slot(&invalid_payload),
        Err(UiValidationError::EmptyActionField {
            field: "approval_id".to_owned()
        })
    );
}
