require "test_helper"

class CommentsTest < ActionDispatch::IntegrationTest
  test "posting a comment" do
    sign_in_as users(:leo)
    event = events(:basketball)

    assert_difference -> { event.comments.count }, 1 do
      post event_comments_path(event), params: { comment: { body: "See you there" } }
    end

    follow_redirect!
    assert_select "#comments .comment p", "See you there"
  end

  test "a blank comment is refused" do
    sign_in_as users(:leo)

    assert_no_difference -> { Comment.count } do
      post event_comments_path(events(:basketball)), params: { comment: { body: "  " } }
    end
  end

  test "the comments fragment lists the discussion without the layout" do
    get event_comments_path(events(:basketball))

    assert_response :success
    assert_no_match(/<html/, response.body)
    assert_select "li.comment", 1
  end

  test "comments are escaped" do
    sign_in_as users(:leo)
    post event_comments_path(events(:basketball)), params: { comment: { body: "<script>alert(1)</script>" } }

    follow_redirect!
    assert_select "#comments script", 0
  end
end
